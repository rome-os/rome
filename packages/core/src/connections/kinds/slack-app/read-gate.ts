// Slack lets an app call conversations.history about once a minute in each
// workspace, so the connection asks it at most that often. A read waits for
// its turn up to a limit, past which it is refused with when to try again.

import { Effect } from "effect";
import { makeFiberRuntime } from "../../actor/fibers.js";
import { SlackApiError } from "../slack/slack.js";

const runtime = makeFiberRuntime();

export interface SlackReadGateOptions {
  /** The least time between two requests. */
  intervalMs: number;
  /** The longest a read waits for its turn, or for a wait Slack asks for. */
  maxWaitMs: number;
}

/** Slack refused a request as too soon, and said how long to wait. */
export class SlackTooSoonError extends SlackApiError {
  constructor(readonly retryAfterMs: number) {
    super("ratelimited", `Slack asked Rome to wait ${retryAfterMs}ms.`);
  }
}

/** How much past its turn a read may still wait out a wait Slack asks for. */
const LATE_MS = 10_000;

function tooSoon(waitMs: number): Error {
  const seconds = Math.ceil(waitMs / 1_000);
  return new Error(
    `Could not read these messages yet: Slack lets Rome read this workspace's history about once a minute, and other reads are waiting. Say that you could not read the earlier messages yet rather than answer as if you had. Try again in ${seconds} seconds.`,
  );
}

export class SlackReadGate {
  /** When the next read may ask Slack. Only a read that will wait books it,
   *  so a refused read keeps no one else waiting. */
  #nextAt = 0;
  /** Until when a retry Slack asked for holds Slack's turn. */
  #heldUntil = 0;

  constructor(private readonly options: SlackReadGateOptions) {}

  /** Runs `call` in its turn, and once more after a wait Slack asks for. A
   *  read whose turn or wait is further off than `maxWaitMs` is refused. */
  run<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    // With a minute's wait, one retry within LATE_MS and requests of up to
    // 15 s, a read ends within the 90 s its callers allow.
    const deadline = Date.now() + this.options.maxWaitMs + LATE_MS;
    const late = (ms: number) => ms > this.options.maxWaitMs || Date.now() + ms > deadline;
    const wait = (ms: number) => (late(ms) ? Effect.fail(tooSoon(ms)) : Effect.sleep(ms));
    const ask = Effect.tryPromise({ try: call, catch: (error) => error });
    const turn = Effect.suspend(() => {
      const now = Date.now();
      const at = Math.max(now, this.#nextAt);
      if (at - now <= this.options.maxWaitMs) this.#nextAt = at + this.options.intervalMs;
      return wait(at - now);
    });
    // A read booked before a retry Slack asked for waits until the retry's
    // turn has passed.
    const clear = Effect.suspend(() => wait(Math.max(0, this.#heldUntil - Date.now())));
    const read = turn.pipe(
      Effect.andThen(clear),
      Effect.andThen(ask),
      Effect.catchIf(
        (error) => error instanceof SlackTooSoonError,
        (error) => {
          const retryIn = (error as SlackTooSoonError).retryAfterMs;
          // Slack's cooldown holds every read; a retry that will run also
          // takes the turn after it.
          const held = Date.now() + retryIn + (late(retryIn) ? 0 : this.options.intervalMs);
          this.#nextAt = Math.max(this.#nextAt, held);
          this.#heldUntil = Math.max(this.#heldUntil, held);
          return Effect.andThen(wait(retryIn), ask);
        },
      ),
    );
    return runtime.runPromise(read, signal ? { signal } : undefined).catch((error: unknown) => {
      throw signal?.aborted ? signal.reason : error;
    });
  }
}
