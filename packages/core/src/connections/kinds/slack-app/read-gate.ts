// Slack lets an app call conversations.history about once a minute in each
// workspace, so the connection asks it at most that often. A read waits for
// its turn up to a limit, past which it is refused with when to try again.

import { Clock, Effect, Semaphore } from "effect";
import { cannot, type SlackAppCannot, SlackTooSoon } from "./errors.js";

export interface SlackReadGateOptions {
  /** The least time between two requests. */
  intervalMs: number;
  /** The longest a read waits for its turn, or for a wait Slack asks for. */
  maxWaitMs: number;
}

/** How much past its turn a read may still wait out a wait Slack asks for. */
const LATE_MS = 10_000;

function tooSoon(waitMs: number): SlackAppCannot {
  const seconds = Math.ceil(waitMs / 1_000);
  return cannot(
    `Could not read these messages yet: Slack lets Rome read this workspace's history about once a minute, and other reads are waiting. Say that you could not read the earlier messages yet rather than answer as if you had. Try again in ${seconds} seconds.`,
  );
}

const isTooSoon = (error: unknown): error is SlackTooSoon => error instanceof SlackTooSoon;

export class SlackReadGate {
  /** When the next read may ask Slack: a turn after the last ask, or when
   *  Slack said to ask again. */
  #nextAt = 0;
  /** Reads waiting for their turn, or in it and not yet asking. */
  #queued = 0;
  /** One read at a time waits for Slack's turn and asks. */
  readonly #turn = Semaphore.makeUnsafe(1);

  constructor(private readonly options: SlackReadGateOptions) {}

  /** Whether no read waits here and the next may ask at once, at `now`. */
  idleAt(now: number): boolean {
    return this.#queued === 0 && this.#nextAt <= now;
  }

  /** Runs `call` in its turn, and once more when Slack asks it to wait. A
   *  read whose turn or wait is further off than `maxWaitMs` is refused. */
  run<A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E | SlackAppCannot, R> {
    const { intervalMs, maxWaitMs } = this.options;
    const gate = this;
    return Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis;
      const ahead = Math.max(0, gate.#nextAt - start) + gate.#queued * intervalMs;
      if (ahead > maxWaitMs) return yield* tooSoon(ahead);
      // With a minute's wait, one retry within LATE_MS and requests of up to
      // 15 s, a read ends within the 90 s its callers allow.
      const deadline = start + maxWaitMs + LATE_MS;
      let queued = true;
      gate.#queued++;
      const leave = Effect.sync(() => {
        if (queued) gate.#queued--;
        queued = false;
      });
      const ask = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const ms = Math.max(0, gate.#nextAt - now);
        if (ms > maxWaitMs || now + ms > deadline) return yield* tooSoon(ms);
        yield* Effect.sleep(ms);
        yield* leave;
        gate.#nextAt = (yield* Clock.currentTimeMillis) + intervalMs;
        return yield* Effect.tapError(call, (error) =>
          isTooSoon(error)
            ? Clock.currentTimeMillis.pipe(
                Effect.map((at) => {
                  gate.#nextAt = at + error.retryAfterMs;
                }),
              )
            : Effect.void,
        );
      });
      const read = Effect.catchIf(ask, isTooSoon, () =>
        // The retry waits for a turn again, so reads arriving meanwhile count it.
        Effect.suspend(() => {
          queued = true;
          gate.#queued++;
          return ask;
        }),
      );
      return yield* gate.#turn
        .withPermits(1)(read)
        .pipe(
          Effect.catch((error) =>
            isTooSoon(error) ? tooSoon(error.retryAfterMs) : Effect.fail(error),
          ),
          Effect.ensuring(leave),
        );
    });
  }
}

/** Slack's allowance for conversations.history: one request a minute in a
 *  workspace, of at most 15 messages. */
const HISTORY_INTERVAL_MS = 60 * 1000;
/** The longest a read holds its turn waiting for Slack's next request. */
const HISTORY_MAX_WAIT_MS = 60 * 1000;

/** How reads of one workspace take turns. Slack allows conversations.replies
 *  its own request a minute, apart from conversations.history. */
export interface SlackReadGates {
  history: Pick<SlackReadGate, "run">;
  replies: Pick<SlackReadGate, "run">;
}

const gateAtAllowance = () =>
  new SlackReadGate({ intervalMs: HISTORY_INTERVAL_MS, maxWaitMs: HISTORY_MAX_WAIT_MS });

/** Gates at Slack's allowance. */
export const slackReadGates = (): SlackReadGates => ({
  history: gateAtAllowance(),
  replies: gateAtAllowance(),
});

/** The gates of every workspace, at Slack's allowance. Slack counts the reads of
 *  a whole workspace, so whoever reads one takes turns at the same gates, and
 *  another workspace's reads wait at none of them. */
export class SlackWorkspaceGates {
  /** By workspace and method. A gate is found again at each read, so one that
   *  went idle can be let go. */
  readonly #gates = new Map<string, SlackReadGate>();

  of(teamId: string): SlackReadGates {
    const turns = (method: keyof SlackReadGates): Pick<SlackReadGate, "run"> => ({
      run: (call) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          this.#gateAt(`${teamId} ${method}`, now).run(call),
        ),
    });
    return { history: turns("history"), replies: turns("replies") };
  }

  /** How many gates are kept. */
  get size(): number {
    return this.#gates.size;
  }

  #gateAt(key: string, now: number): SlackReadGate {
    for (const [each, gate] of this.#gates) if (gate.idleAt(now)) this.#gates.delete(each);
    const gate = this.#gates.get(key) ?? gateAtAllowance();
    this.#gates.set(key, gate);
    return gate;
  }
}
