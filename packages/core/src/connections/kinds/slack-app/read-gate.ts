// Slack lets an app call conversations.history about once a minute in each
// workspace, so the connection asks it at most that often. A read waits for
// its turn up to a limit, past which it is refused with when to try again.

import { Effect, Semaphore } from "effect";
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
  /** When the next read may ask Slack: a turn after the last ask, or when
   *  Slack said to ask again. */
  #nextAt = 0;
  /** Reads waiting for their turn, or in it and not yet asking. */
  #queued = 0;
  /** One read at a time waits for Slack's turn and asks. */
  readonly #turn = Semaphore.makeUnsafe(1);

  constructor(private readonly options: SlackReadGateOptions) {}

  /** Runs `call` in its turn, and once more when Slack asks it to wait. A
   *  read whose turn or wait is further off than `maxWaitMs` is refused. */
  run<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const { intervalMs, maxWaitMs } = this.options;
    const ahead = Math.max(0, this.#nextAt - Date.now()) + this.#queued * intervalMs;
    if (ahead > maxWaitMs) return Promise.reject(tooSoon(ahead));
    // With a minute's wait, one retry within LATE_MS and requests of up to
    // 15 s, a read ends within the 90 s its callers allow.
    const deadline = Date.now() + maxWaitMs + LATE_MS;
    let queued = true;
    this.#queued++;
    const leave = Effect.sync(() => {
      if (queued) this.#queued--;
      queued = false;
    });
    const ask = Effect.suspend(() => {
      const ms = Math.max(0, this.#nextAt - Date.now());
      return ms > maxWaitMs || Date.now() + ms > deadline
        ? Effect.fail(tooSoon(ms))
        : Effect.sleep(ms);
    }).pipe(
      Effect.andThen(leave),
      Effect.andThen(
        Effect.sync(() => {
          this.#nextAt = Date.now() + intervalMs;
        }),
      ),
      Effect.andThen(
        Effect.tryPromise({ try: call, catch: (error) => error }).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              if (error instanceof SlackTooSoonError) {
                this.#nextAt = Date.now() + error.retryAfterMs;
              }
            }),
          ),
        ),
      ),
    );
    const read = ask.pipe(
      Effect.catchIf(
        (error) => error instanceof SlackTooSoonError,
        () => {
          // The retry waits for a turn again, so reads arriving meanwhile count it.
          queued = true;
          this.#queued++;
          return ask;
        },
      ),
    );
    return runtime
      .runPromise(
        this.#turn.withPermits(1)(read).pipe(Effect.ensuring(leave)),
        signal ? { signal } : undefined,
      )
      .catch((error: unknown) => {
        throw signal?.aborted ? signal.reason : error;
      });
  }
}
