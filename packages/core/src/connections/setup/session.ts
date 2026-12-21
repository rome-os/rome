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
// Cancellation ends the setup at once: `cancel()` aborts the setup signal
// (rejecting an in-flight `ctx.step` wait via a race even if its `fn` ignores
// the signal), rejects a coroutine suspended at `prompt`/`redirect`, and
// reports `cancelled` in the same step. What the coroutine still does after
// that, such as a link it was making, changes nothing.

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

export class SetupSession {
  readonly #deps: SetupSessionDeps;
  readonly #abort = new AbortController();
  readonly #workingView: SetupView;

  #state: SetupState;
  #lastView: SetupView | null = null;
  #pending: {
    kind: PendingKind;
    resolve: (answers: Record<string, string>) => void;
    reject: (err: unknown) => void;
  } | null = null;
  #terminal = false;
  /** The number of the form or link the setup waits on, or last waited on. */
  #asked = 0;
  /** The coroutine stands at a park: a form or link, a step's wait, or an end. */
  #parked = false;
  /** Its grant's turn took it: a cancel from then on finds it already past. */
  #granting = false;
  #parkWaiters: Array<() => void> = [];
  readonly #firstPark: Promise<void>;

  constructor(deps: SetupSessionDeps) {
    this.#deps = deps;
    this.#workingView = deps.workingView ?? DEFAULT_WORKING_VIEW;
    this.#state = { status: "presenting", view: this.#workingView };
    // Register the first-park waiter BEFORE the coroutine can park.
    this.#firstPark = this.#nextPark();
    void this.#run();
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
    return this.#parked || this.#terminal ? Promise.resolve() : this.#nextPark();
  }

  /** Called in the turn of the grant this setup ends in, before it writes:
   *  answers whether the setup still wants it, and if so marks it past
   *  cancelling. */
  takeGrant(): boolean {
    if (this.#abort.signal.aborted) return false;
    this.#granting = true;
    return true;
  }

  get state(): SetupState {
    return this.#state;
  }

  get isTerminal(): boolean {
    return this.#terminal;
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

  /** Cancel the setup: it ends now as `cancelled`, its signal aborted and a
   *  `prompt`/`redirect` it waits at rejected; what the coroutine still does
   *  changes nothing, and no commit runs. When its grant's turn already took
   *  it, answers how that grant ended instead. */
  async cancel(): Promise<SetupState> {
    if (this.#terminal) return this.#state;
    // Its grant was taken first; the setup ends as that grant did.
    if (this.#granting) {
      await this.#ended();
      return this.#state;
    }
    this.#abort.abort();
    if (this.#pending) {
      const pending = this.#pending;
      this.#pending = null;
      pending.reject(new SetupAbortError());
    }
    this.#terminate({ status: "cancelled" });
    return this.#state;
  }

  #ended(): Promise<void> {
    if (this.#terminal) return Promise.resolve();
    return this.#nextPark().then(() => this.#ended());
  }

  async #resume(
    kind: PendingKind,
    answers: Record<string, string>,
    asked?: number | null,
  ): Promise<SetupInputOutcome> {
    if (this.#terminal) {
      return { accepted: false, reason: "Setup already finished.", state: this.#state };
    }
    const pending = this.#pending;
    if (!pending || pending.kind !== kind) {
      const reason = kind === "input" ? "Not awaiting input." : "Not awaiting a redirect return.";
      return { accepted: false, reason, state: this.#state };
    }
    if (asked !== undefined && asked !== this.#asked) {
      return { accepted: false, reason: "That step has passed.", state: this.#state };
    }
    const parked = this.#nextPark();
    this.#pending = null;
    this.#parked = false;
    this.#setState({ status: "presenting", view: this.#lastView ?? this.#workingView });
    pending.resolve(answers);
    await parked;
    return { accepted: true, state: this.#state };
  }

  async #run(): Promise<void> {
    const interact: SetupInteraction = {
      prompt: (form) => this.#suspend("input", form),
      show: (view) => this.#show(view),
      redirect: (url) => this.#suspendRedirect(url),
    };
    const ctx: SetupContext = {
      signal: this.#abort.signal,
      step: (label, fn) => this.#step(label, fn),
      renewing: this.#deps.renewing === true,
      ...(this.#deps.startedBy ? { startedBy: this.#deps.startedBy } : {}),
    };
    try {
      const grant = await this.#deps.fn(interact, ctx);
      // The one durable write; `done` is set only after it resolves.
      const committed = await this.#deps.commit(grant, this.#abort.signal);
      const connectionId = committed?.connectionId;
      this.#terminate({
        status: "done",
        grant: {
          summary: grant.summary,
          ...(connectionId ? { connectionId } : {}),
        },
      });
    } catch (err) {
      if (this.#abort.signal.aborted) {
        this.#terminate({ status: "cancelled" });
      } else {
        this.#terminate({ status: "failed", reason: errorMessage(err) });
      }
    }
  }

  #suspend(kind: "input", form: SetupForm & { error?: string }): Promise<Record<string, string>> {
    // A setup cancelled while it worked toward this form never shows it.
    if (this.#abort.signal.aborted) return Promise.reject(new SetupAbortError());
    return new Promise<Record<string, string>>((resolve, reject) => {
      this.#pending = { kind, resolve, reject };
      const step = ++this.#asked;
      const { error, ...rest } = form;
      this.#setState(
        error !== undefined
          ? { status: "awaiting-input", form: rest, error, step }
          : { status: "awaiting-input", form: rest, step },
      );
      this.#park();
    });
  }

  #suspendRedirect(url: string): Promise<Record<string, string>> {
    // A setup cancelled while it made this link never shows it.
    if (this.#abort.signal.aborted) return Promise.reject(new SetupAbortError());
    return new Promise<Record<string, string>>((resolve, reject) => {
      this.#pending = { kind: "redirect", resolve, reject };
      this.#asked += 1;
      this.#setState({ status: "awaiting-redirect", url });
      this.#park();
    });
  }

  #show(view: SetupView): void {
    this.#lastView = view;
    this.#setState({ status: "presenting", view });
  }

  async #step<T>(_label: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#abort.signal.aborted) throw new SetupAbortError();
    // The step entry is a stable park point: render the last shown view (or the
    // working snapshot) while the external event is awaited.
    this.#setState({ status: "presenting", view: this.#lastView ?? this.#workingView });
    this.#park();
    try {
      return await raceAbort(this.#abort.signal, fn);
    } finally {
      // Off the park whether the step answered or threw: the setup runs on.
      this.#parked = false;
    }
  }

  #terminate(state: SetupState): void {
    if (this.#terminal) return;
    this.#setState(state);
    this.#terminal = true;
    this.#park();
  }

  /** A setup that has ended shows nothing more. */
  #setState(state: SetupState): void {
    if (this.#terminal) return;
    this.#state = state;
  }

  /** Notify every waiter registered for the next park (a stable-state boundary:
   *  a verb suspension, a `ctx.step` entry, or a terminal state). */
  #park(): void {
    this.#parked = true;
    const waiters = this.#parkWaiters;
    this.#parkWaiters = [];
    for (const wake of waiters) wake();
  }

  #nextPark(): Promise<void> {
    return new Promise<void>((resolve) => this.#parkWaiters.push(resolve));
  }
}

/** Race a possibly-uncancellable `fn` against the abort signal. The `fn` gets
 *  the signal (so a cooperative wait cancels cleanly), and the runtime also
 *  rejects on abort even if `fn` ignores it — the setup never hangs on a
 *  builder that forgets to honor the signal. */
function raceAbort<T>(signal: AbortSignal, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(new SetupAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new SetupAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    fn(signal).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
