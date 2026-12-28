import type { AgentInputState, InputStatusEvent } from "@rome-os/app-runtime";
import type { AgentTurnHandle, AgentTurnInput, SendTurnOptions } from "./agent-session.js";
import type { ModelSession } from "../domain/model-port.js";
import { sameActor, type TurnActor } from "../domain/turn-facts.js";
import { lowestTier, sameTools, tierOf, type TurnTier } from "../domain/turn-tier.js";
import {
  arrive,
  boundFollow,
  isSteerable,
  canSteer,
  carryOver,
  defer,
  endTurn,
  failedSteerState,
  isSettled,
  joinPrompts,
  markReady,
  nextInput,
  NOTHING_CARRIED,
  release,
  retain,
  seal as sealTurn,
  steer,
  steerOutcome,
  startTurn as startInputTurn,
  supersede,
  SUPERSEDED_INTERRUPT_REASON,
  type Carried,
  type InputPriority,
  type InputTurn,
  type Landing,
  type SubmitPriority,
} from "../domain/input-queue.js";

export {
  SUPERSEDED_INTERRUPT_REASON,
  type InputPriority,
  type Landing,
  type SubmitPriority,
} from "../domain/input-queue.js";

export interface SubmitOptions extends SendTurnOptions {
  /** The model checked before session acquisition. Null names a non-OpenCode route. */
  expectedOpenCodeRoute?: string | null;
  onInputStatus?(status: InputStatusEvent): Promise<void> | void;
  /** Defaults to `next`. */
  priority?: SubmitPriority;
}

/** Where a submitted input landed, and the turn it lands in. */
export interface AgentInputReceipt {
  inputId?: string;
  turnId: string;
  landed: Landing;
  /**
   * Resolves with the turn the input lands in, once that turn has started and
   * holds it: the turn it starts or is prompted in, or the running turn once
   * the model has taken the steer or the turn ends with it sent. A steer the
   * model queues, or one superseded first, lands in a later turn. An input
   * cancelled before any turn takes it never lands, so this never settles.
   */
  turn: Promise<AgentTurnHandle>;
}

/** The options of an input the queue holds, whose priority is the queue's own. */
type QueueOptions = Omit<SubmitOptions, "priority"> & { priority?: InputPriority };

interface Entry {
  input: AgentTurnInput & { inputId: string };
  options: QueueOptions;
  priority: InputPriority;
  state: AgentInputState;
  retained?: boolean;
  turnId: string;
  writes: Promise<void>;
  /** The turn the input lands in, resolved once. */
  turn: Promise<AgentTurnHandle>;
  land(handle: AgentTurnHandle): void;
  /** Its turn will never run: a `continue` input's caller, which waits on it, hears so. */
  fail(error: Error): void;
}

/** The running turn: its handle, its inputs under the domain rules, and its steer in flight. */
interface ActiveInputTurn {
  openCodeRoute?: string;
  handle: AgentTurnHandle;
  turn: InputTurn<Entry>;
  dispatch?: Promise<void>;
  dispatchAttempted?: boolean;
  /** More than one person's input is in the turn: it acts for no one. */
  mixed: boolean;
  /** Who the turn acts for while it is not mixed; once mixed, a community account's input's. */
  actor: SendTurnOptions["actor"];
  /** The lowest tier of the inputs it started with. Only inputs with the same tools steer into it. */
  tier: TurnTier;
}

/**
 * Chat's input lane is separate from the one-result-per-caller task FIFO. It
 * holds the input queue's state over time and drives its rules
 * (`domain/input-queue.ts`): it starts turns, steers through the model
 * session, and writes each input's status in order.
 */
export class AgentInputQueue {
  private active?: ActiveInputTurn;
  private queued: Entry[] = [];
  /** What a superseded turn hands the next turn. */
  private carried: Carried<Entry> = NOTHING_CARRIED;
  private entries = new Map<string, Entry>();
  private closed = false;

  constructor(
    private readonly startTurn: (
      input: AgentTurnInput,
      options: SendTurnOptions,
    ) => AgentTurnHandle,
    private readonly provider: () => Pick<ModelSession, "steerUserInput">,
    private readonly reportError: (error: unknown) => void,
    /**
     * Another person's input joined running turn `turnId`: from now on it
     * acts for `actor`. A promise it returns settles before that input goes
     * to the model; a rejection keeps the input back for a turn of its own.
     */
    private readonly mixActors: (
      turnId: string,
      actor?: TurnActor,
    ) => void | Promise<unknown> = () => {},
    /** A turn outside the queue holds the session now, so a turn the queue starts waits behind it. */
    private readonly sessionHeld: () => boolean = () => false,
  ) {}

  get busy(): boolean {
    return !!this.active || this.queued.length > 0 || this.carried.inputs.length > 0;
  }

  submit(input: AgentTurnInput & { inputId: string }, options: QueueOptions): AgentInputReceipt {
    if (this.closed) throw new Error("Input queue is closed");
    const existing = this.entries.get(input.inputId);
    if (existing) {
      return {
        inputId: input.inputId,
        turnId: existing.turnId,
        landed: "queued",
        turn: existing.turn,
      };
    }
    let land!: (handle: AgentTurnHandle) => void;
    let fail!: (error: Error) => void;
    const turn = new Promise<AgentTurnHandle>((resolve, reject) => {
      land = resolve;
      fail = reject;
    });
    // Only a `continue` input's turn rejects, and its caller awaits it.
    void turn.catch(() => undefined);
    const entry: Entry = {
      input,
      options,
      priority: options.priority ?? "next",
      state: "queued",
      turnId: "",
      writes: Promise.resolve(),
      turn,
      land,
      fail,
    };
    this.entries.set(input.inputId, entry);
    const active = this.active;
    // An input whose tier has other tools never joins the running turn, nor
    // stops it: it waits for a turn of its own (docs/design/access.md).
    const arrival =
      active &&
      (!sameTools(inputTier(entry), active.tier) ||
        active.openCodeRoute !== options.openCodeRoute ||
        (options.openCodeRoute && entry.priority !== "now"))
        ? { landing: "queued" as const, supersede: false }
        : arrive(active?.turn, entry.priority, !active && this.sessionHeld());
    if (!active) {
      this.start(entry);
      return { inputId: input.inputId, turnId: entry.turnId, landed: arrival.landing, turn };
    }
    entry.turnId = active.handle.id;
    this.queued.push(entry);
    void this.update(entry, "queued").catch(this.reportError);
    if (entry.priority === "now") {
      if (arrival.supersede) {
        active.turn = supersede(active.turn);
        void active.handle.stop(SUPERSEDED_INTERRUPT_REASON).catch(this.reportError);
      }
    } else {
      this.flush();
    }
    return { inputId: input.inputId, turnId: entry.turnId, landed: arrival.landing, turn };
  }

  /** Whether `turnId` is a turn this queue started. */
  owns(turnId: string): boolean {
    return this.active?.handle.id === turnId;
  }

  /** At dispatch only a system turn with no inherited user work can
   * follow a new pick. An outside-queue system turn never inherits work. */
  followSystemRoute(turnId: string, route: string | undefined): boolean {
    const active = this.active;
    if (active?.handle.id !== turnId) return true;
    const { first, bound, interrupted } = active.turn;
    if (first.priority !== "continue" || bound.length || interrupted.length) return false;
    active.openCodeRoute = route;
    return true;
  }

  private start(first: Entry): void {
    // A turn takes in only queued inputs with its first input's tools; the
    // rest keep their places for turns of their own.
    const tier = inputTier(first);
    const compatible = (entry: Entry) =>
      sameTools(inputTier(entry), tier) &&
      entry.options.openCodeRoute === first.options.openCodeRoute;
    // So does what a stopped turn handed on: it waits for an input with its tools.
    const handedOn = this.carried.inputs[0] ?? this.carried.interrupted[0];
    const takesHandedOn = !handedOn || compatible(handedOn);
    const { turn, queued } = startInputTurn(
      first,
      this.queued.filter(compatible),
      takesHandedOn ? this.carried : NOTHING_CARRIED,
    );
    this.queued = this.queued.filter((entry) => queued.includes(entry) || !compatible(entry));
    if (takesHandedOn) this.carried = NOTHING_CARRIED;
    // Inputs from more than one person in one turn leave it acting for no one,
    // so nothing it does is taken as any one of theirs.
    const joined = [...turn.interrupted, ...turn.prompted];
    const mixed = joined.some((part) => !sameActor(part.options.actor, first.options.actor));
    // The guardian asked for the turn when any of its inputs is theirs.
    const askedByGuardian = [first, ...joined].some((part) => part.options.askedByGuardian);
    const { actor: _firstActor, ...rest } = first.options;
    const actor = mixed ? communityActor([first, ...joined]) : first.options.actor;
    // A turn's tools follow its tier from its start (docs/design/access.md).
    // Work a stopped turn hands on joins only a turn with its tools, so the
    // lowest of the inputs' tiers is theirs alike; taking it keeps that so.
    const turnTier = lowestTier([first, ...joined].map(inputTier));
    const prompt = joinPrompts(
      first.input,
      turn.prompted.map((part) => part.input),
      turn.interrupted.map((part) => part.input),
    );
    // A `continue` turn's prompt is the system's, no message of the chat: the
    // id the queue keys it by is not sent on as one.
    const { inputId: _queueKey, ...systemPrompt } = prompt;
    // A continuation of a turn of several people's input is one too.
    const severalPeople =
      mixed || [first, ...joined].some((part) => part.options.severalPeople === true);
    const handle = this.startTurn(
      first.priority === "continue" && turn.prompted.length === 1 ? systemPrompt : prompt,
      {
        ...rest,
        ...(actor && { actor }),
        tier: turnTier,
        ...(severalPeople && { severalPeople: true as const }),
        ...(askedByGuardian && { askedByGuardian: true as const }),
      },
    );
    this.active = {
      handle,
      turn,
      mixed,
      actor,
      tier: turnTier,
      openCodeRoute: first.options.openCodeRoute,
    };
    // The first input lands before the rest, so its reader sees the turn first.
    for (const part of [first, ...turn.prompted.filter((part) => part !== first)]) {
      part.turnId = handle.id;
      part.land(handle);
    }
    for (const part of turn.prompted) void this.update(part, "queued").catch(this.reportError);
  }

  /** Cancel the prompts of a turn stopped before dispatch. */
  async cancelUnsent(turnId: string): Promise<void> {
    const active = this.active;
    if (active?.handle.id !== turnId) return;
    await Promise.all(active.turn.prompted.map((entry) => this.update(entry, "cancelled")));
  }

  /** A superseded turn hands its inputs on. A stopped OpenCode turn
   * must never leave them in the next model's transcript. */
  async stoppedBeforeSend(turnId: string, stoppedByGuardian: boolean): Promise<void> {
    const active = this.active;
    if (active?.openCodeRoute && (stoppedByGuardian || !active.turn.superseded))
      await this.cancelUnsent(turnId);
  }

  async beforeSend(turnId: string): Promise<void> {
    const active = this.active;
    if (active?.handle.id !== turnId) return;
    await Promise.all(
      [active.turn.first, ...active.turn.bound].map((entry) => this.update(entry, "submitted")),
    );
  }

  /** A durable submission can finish before the last route check or Stop.
   * Only crossing this boundary leaves delivery uncertain on failure. */
  beginDispatch(turnId: string): void {
    if (this.active?.handle.id === turnId) this.active.dispatchAttempted = true;
  }

  ready(turnId: string): void {
    const active = this.active;
    if (active?.handle.id !== turnId) return;
    active.turn = markReady(active.turn);
    this.flush();
  }

  async observe(event: InputStatusEvent, turnId: string): Promise<void> {
    const entry = this.entries.get(event.inputId);
    if (!entry) return;
    entry.turnId = turnId;
    if (event.state === "queued") entry.retained = true;
    await this.update(entry, event.state);
    const active = this.active;
    if (active?.handle.id !== turnId) return;
    if (event.state === "consumed") entry.land(active.handle);
    if (event.state === "queued") {
      // sendUserInput(inputId) will adopt the retained input, never enqueue a second copy.
      const retained = retain(active.turn, entry, this.queued);
      active.turn = retained.turn;
      this.queued = retained.queued;
    } else if (event.state === "consumed" && active.turn.pending === entry) {
      active.turn = release(active.turn, entry);
      this.flush();
    }
    const bound = boundFollow(active.turn, entry, event.state);
    if (bound) await Promise.all(bound.map((input) => this.update(input, event.state)));
  }

  private flush(): void {
    const active = this.active;
    const provider = this.provider();
    if (!active || active.openCodeRoute || !canSteer(active.turn) || !provider.steerUserInput)
      return;
    // A `continue` input waits for a turn of its own; one behind it may go in.
    // So does an input whose tier has other tools: a running turn's tools were
    // settled when it started, so no input runs with another tier's tools.
    const index = this.queued.findIndex(
      (entry) =>
        !entry.retained &&
        !entry.options.openCodeRoute &&
        isSteerable(entry) &&
        sameTools(inputTier(entry), active.tier),
    );
    if (index < 0) return;
    const [entry] = this.queued.splice(index, 1);
    const joins = entry.options.actor;
    let mixing: Promise<boolean> | undefined;
    if (
      active.mixed ? !active.actor && joins?.kind === "community" : !sameActor(joins, active.actor)
    ) {
      active.mixed = true;
      active.actor = communityActor([{ options: { actor: active.actor } }, entry]);
      const mixed = this.mixActors(active.handle.id, active.actor);
      if (mixed)
        mixing = mixed.then(
          () => true,
          () => false,
        );
    }
    active.turn = steer(active.turn, entry);
    entry.turnId = active.handle.id;
    active.dispatch = (async () => {
      try {
        // Persist the dispatch boundary before a provider can observe input.
        await this.update(entry, "submitted");
        // The turn names whom it now acts for before the input reaches the
        // model; when it cannot, the input waits for a turn of its own.
        const named = mixing ? await mixing : true;
        if (mixing && entry.state === "cancelled") return;
        if (!named && this.active === active) {
          active.turn = defer(active.turn);
          this.queued.unshift(entry);
          await this.update(entry, "queued");
          return;
        }
        if (this.active !== active || active.turn.sealed) {
          if (entry.state !== "cancelled") {
            this.queued.unshift(entry);
            await this.update(entry, "queued");
            this.startNext();
          }
          return;
        }
        const result = await provider.steerUserInput!({
          inputId: entry.input.inputId,
          text: entry.input.prompt,
          images: entry.input.images,
          reasoningEffort: entry.input.reasoningEffort,
        });
        const outcome = steerOutcome(entry.state, result);
        if (outcome === "settled") return;
        if (outcome === "deferred") {
          active.turn = defer(active.turn);
          this.queued.unshift(entry);
          await this.update(entry, "queued");
          if (this.active !== active && !this.active && !this.closed) this.startNext();
        } else {
          await this.update(entry, "accepted");
        }
      } catch (error) {
        const state = failedSteerState(entry.state);
        if (state) await this.update(entry, state);
        this.reportError(error);
      }
    })().catch(this.reportError);
  }

  async seal(turnId: string): Promise<void> {
    const active = this.active;
    if (active?.handle.id !== turnId) return;
    active.turn = sealTurn(active.turn);
    await active.dispatch;
  }

  /**
   * Turn `turnId` ended. `completed` says the provider finished it, even when a
   * `now` input asked to stop it, so a superseded turn hands no interrupted
   * work on.
   */
  finish(turnId: string, completed = false, stoppedByGuardian = false): void {
    const active = this.active;
    if (active?.handle.id !== turnId) return;
    active.turn = sealTurn(active.turn);
    this.active = undefined;
    const stopped = stoppedByGuardian && !!active.openCodeRoute;
    if (active.turn.superseded && !stopped) {
      // A continuation's prompt is the system's, which the model already
      // acted on: a turn that supersedes it hands none of it on, as an
      // `after` turn's never was.
      const carried = carryOver(active.turn, this.queued, completed);
      this.carried = {
        inputs: carried.inputs.filter((entry) => {
          if (active.openCodeRoute && isSettled(entry.state)) return false;
          // A worker can die after accepting a prompt but before reporting
          // consumption. Never requeue that prompt into its replacement.
          if (
            active.openCodeRoute &&
            active.dispatchAttempted &&
            (entry.state === "accepted" || entry.state === "submitted")
          ) {
            void this.update(entry, "unknown").catch(this.reportError);
            return false;
          }
          return isSteerable(entry);
        }),
        interrupted: carried.interrupted.filter(isSteerable),
      };
    } else {
      for (const [entry, state] of endTurn(active.turn, this.queued)) {
        // Settle every pre-send exit here, including failures before a sink
        // attaches. A submitted input is uncertain only after an actual send.
        const unsent =
          active.openCodeRoute &&
          !active.dispatchAttempted &&
          (entry.state === "queued" || entry.state === "submitted");
        if (state === "unknown") entry.land(active.handle);
        void this.update(entry, unsent ? "cancelled" : state).catch(this.reportError);
      }
    }
    this.startNext();
    // Retain a bounded deduplication window; durable identities live in the repository.
    if (this.entries.size > 256) {
      for (const [id, entry] of this.entries) {
        if (isSettled(entry.state)) this.entries.delete(id);
        if (this.entries.size <= 256) break;
      }
    }
  }

  private startNext(): void {
    if (this.active || this.closed) return;
    // What a stopped turn handed on goes on with its own tools: the next turn
    // starts with the first queued input that has them, else with the handed-on
    // input itself.
    const handedOn = this.carried.inputs[0] ?? this.carried.interrupted[0];
    if (handedOn) {
      const tier = inputTier(handedOn);
      const index = this.queued.findIndex(
        (entry) =>
          sameTools(inputTier(entry), tier) &&
          entry.options.openCodeRoute === handedOn.options.openCodeRoute,
      );
      if (index > 0) {
        this.queued = [this.queued[index]!, ...this.queued.filter((_, at) => at !== index)];
      } else if (index < 0 && this.carried.inputs.length > 0) {
        const resumed = nextInput([], this.carried);
        this.carried = resumed.carried;
        if (resumed.next) this.start(resumed.next);
        return;
      }
    }
    const { next, queued, carried } = nextInput(this.queued, this.carried);
    if (!next) return;
    this.queued = queued;
    this.carried = carried;
    this.start(next);
  }

  cancel(turnId: string): void {
    const active = this.active;
    if (active?.handle.id !== turnId) return;
    active.turn = sealTurn(active.turn);
    for (const entry of [active.turn.pending, ...this.queued, ...this.carried.inputs]) {
      if (!entry) continue;
      void this.update(entry, "cancelled").catch(this.reportError);
      // A continuation that never ran ends its caller's wait, as an `after`
      // turn's caller gets a turn that fails.
      if (!isSteerable(entry)) entry.fail(new Error("The session closed before this turn ran"));
    }
    this.queued = [];
    this.carried = NOTHING_CARRIED;
  }

  close(): void {
    this.closed = true;
    if (this.active) this.cancel(this.active.handle.id);
  }

  private update(entry: Entry, state: AgentInputState): Promise<void> {
    entry.state = state;
    // A late steer is queued locally for adoption, but the provider
    // already accepted it. A crash or cancellation cannot undo delivery.
    if (entry.retained) {
      if (state === "queued") state = "accepted";
      if (state === "cancelled" || state === "failed") state = "unknown";
    }
    const event: InputStatusEvent = {
      type: "input_status",
      inputId: entry.input.inputId,
      turnId: entry.turnId,
      state,
    };
    entry.writes = entry.writes.then(() => entry.options.onInputStatus?.(event));
    return entry.writes;
  }
}

/** The tier of one input the queue holds, which the session settled when it was submitted. */
function inputTier(entry: {
  options: Pick<QueueOptions, "actor" | "tierSource" | "tier">;
}): TurnTier {
  return entry.options.tier ?? tierOf(entry.options.actor, entry.options.tierSource);
}

/**
 * Whom a turn of several people's inputs acts for: no one, unless one of them
 * is a community account's. Then that account's, so the turn is refused what
 * that account's turn is and its work never falls to the guardian
 * (docs/product/access/between-concepts.md, requirement 6).
 */
function communityActor(
  parts: readonly { options: Pick<QueueOptions, "actor"> }[],
): TurnActor | undefined {
  return parts.find((part) => part.options.actor?.kind === "community")?.options.actor;
}
