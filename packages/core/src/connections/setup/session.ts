// Connection setup coroutine pump. Vocabulary: docs/design/connections.md.
//
// One session drives one builder-written `setup(interact, ctx)` coroutine.
// The pump suspends the coroutine at each verb; the pending verb IS the
// poll-able state. `show()` is genuinely non-blocking, so the runtime also holds
// a `presenting` snapshot (the last shown view, or a default working view) that
// is what a cold re-attach renders while the coroutine is blocked inside a
// `ctx.step` external-event wait.
//
// Terminal grant: the coroutine's `return` is the ONE durable write. The
// pump calls `commit` with the returned grant and only then reports `done` —
// so `done` is never observable before the ledger write lands. Abandoning or
// cancelling runs no commit at all: nothing half-granted is ever observable.
//
// The coroutine and its commit are one fiber. Cancellation ends the setup at
// once: `cancel()` reports `cancelled` and interrupts the fiber wherever it
// waits. What it still lets go of after that changes nothing.

import { Cause, Deferred, Effect, Fiber, Stream, SubscriptionRef } from "effect";
import { makeFiberRuntime } from "../actor/fibers.js";
import { promised } from "../promised.js";
import type {
  SetupCommitted,
  SetupGrant,
  SetupContext,
  SetupFn,
  SetupForm,
  SetupInteraction,
  SetupState,
  SetupView,
} from "./types.js";

/** A setup was cancelled before its grant was written. */
export class SetupAbortError extends Error {
  constructor() {
    super("Setup cancelled.");
    this.name = "SetupAbortError";
  }
}

/** The default snapshot shown while a coroutine awaits an external event inside
 *  `ctx.step` before it has shown any view of its own. */
const DEFAULT_WORKING_VIEW: SetupView = { progress: true, body: ["Working…"] };

/** The outcome of feeding input (or a redirect return) into a session: whether
 *  the runtime consumed it, plus the settled state that resulted. */
export interface SetupInputOutcome {
  accepted: boolean;
  reason?: string;
  state: SetupState;
}

export interface SetupSessionDeps {
  /** The builder's coroutine. */
  fn: SetupFn;
  /** The single durable write, run exactly once when the coroutine returns. A
   *  throw here fails the setup (nothing partial is left observable). It
   *  answers the connection it wrote, which `done` reports. */
  commit: (grant: SetupGrant, signal: AbortSignal) => Promise<SetupCommitted | void>;
  /** Optional override of the default working view (progress snapshot). */
  workingView?: SetupView;
  /** The setup renews a connection that already names its account. */
  renewing?: boolean;
  /** As in {@link SetupContext}. */
  connectionId?: string;
  /** The Rome Cloud account of the person who started the setup. */
  startedBy?: string;
  /** The new address the setup connects an added service to. */
  address?: string;
  /** As in {@link SetupContext}. */
  held?: SetupContext["held"];
}

type PendingKind = "input" | "redirect";

/** Where the setup stands: its state, and whether the coroutine is parked at a
 *  form, a link, a step's wait or an end. */
interface Standing {
  state: SetupState;
  parked: boolean;
  terminal: boolean;
}

/** Runs every session's fiber. It holds nothing that needs disposing. */
const runtime = makeFiberRuntime();

export class SetupSession {
  readonly #deps: SetupSessionDeps;
  readonly #workingView: SetupView;
  readonly #running: Fiber.Fiber<void>;
  readonly #standing: SubscriptionRef.SubscriptionRef<Standing>;
  readonly #firstPark: Promise<void>;

  #lastView: SetupView | null = null;
  #pending: { kind: PendingKind; answer: Deferred.Deferred<Record<string, string>> } | null = null;
  /** The number of the form or link the setup waits on, or last waited on. */
  #asked = 0;
  #cancelled = false;
  /** Its grant's turn took it: a cancel from then on finds it already past. */
  #granting = false;

  constructor(deps: SetupSessionDeps) {
    this.#deps = deps;
    this.#workingView = deps.workingView ?? DEFAULT_WORKING_VIEW;
    this.#standing = runtime.runSync(
      SubscriptionRef.make<Standing>({
        state: { status: "presenting", view: this.#workingView },
        parked: false,
        terminal: false,
      }),
    );
    // Subscribed before the coroutine can park.
    this.#firstPark = this.#until((s) => s.parked || s.terminal);
    this.#running = runtime.runFork(this.#coroutine());
  }

  /** Resolves once the coroutine has reached its first stable state (its first
   *  verb, or a terminal state). The manager awaits this so the start response
   *  carries the real initial state. */
  started(): Promise<void> {
    return this.#firstPark;
  }

  /** Resolves once the setup stands at a form, a link, a step's wait or an
   *  end: at once when it does now, else at its next. A start that joins it
   *  waits for this. */
  standing(): Promise<void> {
    return this.#until((s) => s.parked || s.terminal);
  }

  /** Called in the turn of the grant this setup ends in, before it writes:
   *  answers whether the setup still wants it, and if so marks it past
   *  cancelling. */
  takeGrant(): boolean {
    if (this.#cancelled) return false;
    this.#granting = true;
    return true;
  }

  get state(): SetupState {
    return this.#now.state;
  }

  get isTerminal(): boolean {
    return this.#now.terminal;
  }

  /** The number of the form or link the setup waits on now, or null. An
   *  answer passes the one its sender saw, and is refused once that one has
   *  passed. */
  get asking(): number | null {
    return this.#pending ? this.#asked : null;
  }

  /** Feed the guardian's answers to a coroutine suspended at `prompt`. Idempotent
   *  against late/double delivery: a call when not awaiting input is rejected
   *  (`accepted: false`) rather than mis-applied. Resolves once the coroutine has
   *  settled at its next stable state (which may be a re-prompt carrying a
   *  validation error, the next view, or a terminal state). */
  provideInput(answers: Record<string, string>, asked?: number | null): Promise<SetupInputOutcome> {
    return this.#resume("input", answers, asked);
  }

  /** Feed the return-leg payload to a coroutine suspended at `redirect`. */
  provideReturn(
    payload: Record<string, string>,
    asked?: number | null,
  ): Promise<SetupInputOutcome> {
    return this.#resume("redirect", payload, asked);
  }

  /** Cancel the setup: it ends now as `cancelled`, its coroutine is
   *  interrupted wherever it waits, and no commit runs. When its grant's turn
   *  already took it, answers how that grant ended instead. */
  async cancel(): Promise<SetupState> {
    if (this.#now.terminal) return this.#now.state;
    // Its grant was taken first; the setup ends as that grant did.
    if (this.#granting) {
      await this.#until((s) => s.terminal);
      return this.#now.state;
    }
    this.#cancelled = true;
    this.#pending = null;
    this.#terminate({ status: "cancelled" });
    // What the coroutine holds may take a while to let go; nobody waits for it.
    runtime.runFork(Fiber.interrupt(this.#running));
    return this.#now.state;
  }

  get #now(): Standing {
    return SubscriptionRef.getUnsafe(this.#standing);
  }

  #set(next: Partial<Standing>): void {
    runtime.runSync(SubscriptionRef.update(this.#standing, (s) => ({ ...s, ...next })));
  }

  /** Resolves once the setup stands where `reached` holds: at once when it
   *  does now. */
  #until(reached: (s: Standing) => boolean): Promise<void> {
    return runtime
      .runPromise(Stream.runHead(Stream.filter(SubscriptionRef.changes(this.#standing), reached)))
      .then(() => undefined);
  }

  async #resume(
    kind: PendingKind,
    answers: Record<string, string>,
    asked?: number | null,
  ): Promise<SetupInputOutcome> {
    if (this.#now.terminal) {
      return { accepted: false, reason: "Setup already finished.", state: this.#now.state };
    }
    const pending = this.#pending;
    if (!pending || pending.kind !== kind) {
      const reason = kind === "input" ? "Not awaiting input." : "Not awaiting a redirect return.";
      return { accepted: false, reason, state: this.#now.state };
    }
    if (asked !== undefined && asked !== this.#asked) {
      return { accepted: false, reason: "That step has passed.", state: this.#now.state };
    }
    this.#pending = null;
    this.#show(this.#lastView ?? this.#workingView, false);
    runtime.runSync(Deferred.succeed(pending.answer, answers));
    await this.standing();
    return { accepted: true, state: this.#now.state };
  }

  /** The coroutine, then its commit, ending the setup `done` or `failed`. A
   *  cancel interrupts it, and has already ended the setup `cancelled`. */
  #coroutine(): Effect.Effect<void> {
    const interact: SetupInteraction = {
      prompt: ({ error, ...form }) =>
        this.#ask("input", (step) =>
          error !== undefined
            ? { status: "awaiting-input", form, error, step }
            : { status: "awaiting-input", form, step },
        ),
      show: (view) => {
        this.#lastView = view;
        this.#show(view, this.#now.parked);
      },
      redirect: (url) => this.#ask("redirect", () => ({ status: "awaiting-redirect", url })),
    };
    const ctx: SetupContext = {
      step: (_label, wait) => this.#step(wait),
      renewing: this.#deps.renewing === true,
      ...(this.#deps.connectionId ? { connectionId: this.#deps.connectionId } : {}),
      ...(this.#deps.startedBy ? { startedBy: this.#deps.startedBy } : {}),
      ...(this.#deps.address ? { address: this.#deps.address } : {}),
      held: this.#deps.held ?? (async () => []),
    };
    // In a later turn: a setup that asks nothing may commit before its maker
    // holds the session.
    return Effect.yieldNow.pipe(
      Effect.andThen(Effect.suspend(() => this.#deps.fn(interact, ctx))),
      Effect.flatMap((grant) =>
        // The one durable write; `done` is set only after it resolves.
        Effect.map(
          promised((signal) => this.#deps.commit(grant, signal)),
          (committed): SetupState => ({
            status: "done",
            grant: { summary: grant.summary, ...committed },
          }),
        ),
      ),
      Effect.matchCause({
        onSuccess: (state) => this.#terminate(state),
        onFailure: (cause) =>
          this.#terminate({ status: "failed", reason: errorMessage(Cause.squash(cause)) }),
      }),
      Effect.scoped,
    );
  }

  /** Park at a form or link until it is answered. */
  #ask(
    kind: PendingKind,
    state: (step: number) => SetupState,
  ): Effect.Effect<Record<string, string>> {
    return Effect.suspend(() => {
      const answer = Deferred.makeUnsafe<Record<string, string>>();
      this.#pending = { kind, answer };
      this.#asked += 1;
      this.#set({ state: state(this.#asked), parked: true });
      return Deferred.await(answer);
    });
  }

  #show(view: SetupView, parked: boolean): void {
    if (this.#now.terminal) return;
    this.#set({ state: { status: "presenting", view }, parked });
  }

  /** Park at a step while `wait` runs. */
  #step<A, E, R>(wait: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => {
      this.#show(this.#lastView ?? this.#workingView, true);
      return wait;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (!this.#now.terminal) this.#set({ parked: false });
        }),
      ),
    );
  }

  /** A setup that has ended shows nothing more. */
  #terminate(state: SetupState): void {
    if (this.#now.terminal) return;
    this.#set({ state, parked: true, terminal: true });
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
