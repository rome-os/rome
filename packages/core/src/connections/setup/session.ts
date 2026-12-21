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
// Everything a session waits on runs as a fiber of the session's scope: the
// coroutine with its commit, each `ctx.step`, and each `prompt`/`redirect`.
// Cancellation ends the setup at once: `cancel()` reports `cancelled` and
// closes the scope, which interrupts them all, so `ctx.signal` and the step's
// signal abort and the coroutine's pending await rejects, even where a step's
// `fn` ignores its signal. What the coroutine still does after that, such as a
// link it was making, changes nothing.

import { Deferred, Effect, Exit, FiberSet, Scope, Stream, SubscriptionRef } from "effect";
import { makeFiberRuntime } from "../actor/fibers.js";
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

/** Thrown to unwind a coroutine when its setup is cancelled. */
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
  /** The Rome Cloud account of the person who started the setup. */
  startedBy?: string;
}

type PendingKind = "input" | "redirect";

/** Where the setup stands: its state, and whether the coroutine is parked at a
 *  form, a link, a step's wait or an end. */
interface Standing {
  state: SetupState;
  parked: boolean;
  terminal: boolean;
}

/** Runs every session's fibers. A session's own fibers live in its scope, so
 *  the runtime itself holds nothing that needs disposing. */
const runtime = makeFiberRuntime();

export class SetupSession {
  readonly #deps: SetupSessionDeps;
  readonly #workingView: SetupView;
  /** Closed by `cancel()`: interrupts every fiber `#fork` started. */
  readonly #scope: Scope.Closeable = Scope.makeUnsafe();
  readonly #fork: <A>(effect: Effect.Effect<A, unknown>) => Promise<A>;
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
    this.#fork = runtime.runSync(
      Scope.provide(this.#scope)(FiberSet.makeRuntimePromise<never, unknown, unknown>()),
    );
    // Subscribed before the coroutine can park.
    this.#firstPark = this.#until((s) => s.parked || s.terminal);
    // Rejects only when cancelled, which has already ended the setup.
    this.#fork(this.#coroutine()).catch(() => {});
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

  /** Cancel the setup: it ends now as `cancelled`, and every wait of its
   *  coroutine is interrupted; what the coroutine still does changes nothing,
   *  and no commit runs. When its grant's turn already took it, answers how
   *  that grant ended instead. */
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
    await runtime.runPromise(Scope.close(this.#scope, Exit.void));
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
  #coroutine(): Effect.Effect<void, unknown> {
    const interact: SetupInteraction = {
      prompt: (form) => {
        const { error, ...rest } = form;
        const step = this.#asked + 1;
        return this.#ask(
          "input",
          error !== undefined
            ? { status: "awaiting-input", form: rest, error, step }
            : { status: "awaiting-input", form: rest, step },
        );
      },
      show: (view) => {
        this.#lastView = view;
        this.#show(view, this.#now.parked);
      },
      redirect: (url) => this.#ask("redirect", { status: "awaiting-redirect", url }),
    };
    // One signal spans the coroutine and its commit: `ctx.signal` aborts on a
    // cancel that lands while the grant waits for its turn.
    const ended = Effect.tryPromise({
      try: async (signal): Promise<SetupState> => {
        const grant = await this.#deps.fn(interact, {
          signal,
          step: (_label, fn) => this.#step(fn),
          renewing: this.#deps.renewing === true,
          ...(this.#deps.startedBy ? { startedBy: this.#deps.startedBy } : {}),
        });
        // The one durable write; `done` is set only after it resolves.
        const committed = await this.#deps.commit(grant, signal);
        const connectionId = committed?.connectionId;
        return {
          status: "done",
          grant: { summary: grant.summary, ...(connectionId ? { connectionId } : {}) },
        };
      },
      catch: (err) => err,
    });
    return Effect.match(ended, {
      onSuccess: (state) => this.#terminate(state),
      onFailure: (err) => this.#terminate({ status: "failed", reason: errorMessage(err) }),
    });
  }

  /** Park at a form or link until it is answered. */
  #ask(kind: PendingKind, state: SetupState): Promise<Record<string, string>> {
    // A setup cancelled while it worked toward this form or link never shows it.
    if (this.#cancelled) return Promise.reject(new SetupAbortError());
    const answer = Deferred.makeUnsafe<Record<string, string>>();
    this.#pending = { kind, answer };
    this.#asked += 1;
    this.#set({ state, parked: true });
    return this.#fork(Deferred.await(answer)).catch(() => {
      throw new SetupAbortError();
    });
  }

  #show(view: SetupView, parked: boolean): void {
    if (this.#now.terminal) return;
    this.#set({ state: { status: "presenting", view }, parked });
  }

  /** Park at a step while its `fn` runs. A cancel interrupts the step even
   *  where `fn` ignores its signal. */
  #step<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#cancelled) return Promise.reject(new SetupAbortError());
    this.#show(this.#lastView ?? this.#workingView, true);
    const unpark = Effect.sync(() => {
      if (!this.#now.terminal) this.#set({ parked: false });
    });
    // The step's failure comes back as a value: a fiber set keeps its first
    // failed fiber's error for as long as the set lives.
    const settled = Effect.promise((signal) =>
      // A `fn` that throws before it returns a promise fails the step too.
      new Promise<T>((resolve) => resolve(fn(signal))).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    );
    return this.#fork(Effect.ensuring(settled, unpark)).then(
      (result) => {
        if (result.ok) return result.value;
        throw result.error;
      },
      () => {
        throw new SetupAbortError();
      },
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
