// The mailbox of one connection group: the kinds that exclude each other share
// one. Every change to a group's connections is a turn of its mailbox, and
// turns run one at a time, in the order posted. A turn decides and writes the
// local database; work that waits on anything outside, such as a platform, runs
// beside the mailbox and posts a turn with its result. Nothing outside
// connections/ sees this file or its Effect types.

import { AsyncLocalStorage } from "node:async_hooks";
import { Cause, Effect, Exit, Fiber, Layer, ManagedRuntime, Queue, Scheduler } from "effect";

/** Fibers yield to each other on microtasks, not on Node's `setImmediate` as
 *  Effect does by default, so a test that fakes timers still sees turns run. */
const FIBER_SCHEDULER = new Scheduler.MixedScheduler("async", (run) => {
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled) run();
  });
  return () => {
    cancelled = true;
  };
});

export interface GroupActor {
  /** Run `work` as a turn, once every turn posted before it has finished.
   *  Settles as `work` does. */
  turn<T>(work: () => Promise<T>): Promise<T>;
  /** Run `work` beside the mailbox. It is interrupted at {@link stop}: what it
   *  would post after that is never handled. Settles when `work` ends, and
   *  rejects when it fails or is interrupted. */
  spawn(work: Effect.Effect<void>): Promise<void>;
  /** Stop: no turn is handled after it, a turn still queued is rejected, and
   *  spawned work is interrupted. */
  stop(): Promise<void>;
}

const STOPPED: GroupActor = {
  turn: () => Promise.reject(new Error("connection group stopped")),
  spawn: () => Promise.reject(new Error("connection group stopped")),
  stop: async () => {},
};

export class GroupActors {
  private readonly runtime = ManagedRuntime.make(
    Layer.succeed(Scheduler.Scheduler)(FIBER_SCHEDULER),
  );
  private readonly actors = new Map<string, GroupActor>();
  private stopped = false;

  /** The actor of the group named `key`, started on first use. Once stopped,
   *  every group refuses turns. */
  of(key: string): GroupActor {
    let actor = this.actors.get(key);
    if (!actor) {
      if (this.stopped) return STOPPED;
      actor = this.start();
      this.actors.set(key, actor);
    }
    return actor;
  }

  /** Stop every actor. */
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.actors.values()].map((actor) => actor.stop()));
    this.actors.clear();
  }

  private start(): GroupActor {
    const { runtime } = this;
    const mailbox = runtime.runSync(Queue.unbounded<() => Promise<void>>());
    const loop = Effect.forever(
      Effect.flatMap(Queue.take(mailbox), (turn) => Effect.promise(turn)),
    );
    const fiber = runtime.runFork(loop);
    const spawned = new Set<Fiber.Fiber<void>>();
    /** The callers of turns not yet started. */
    const queued = new Set<(err: unknown) => void>();
    let stopped = false;
    return {
      turn<T>(work: () => Promise<T>): Promise<T> {
        if (stopped) return Promise.reject(new Error("connection group stopped"));
        // A turn runs in the caller's async context, as an await would.
        const inContext = AsyncLocalStorage.snapshot();
        return new Promise<T>((resolve, reject) => {
          queued.add(reject);
          Queue.offerUnsafe(mailbox, () => {
            queued.delete(reject);
            // A turn that throws before it returns a promise rejects its caller
            // like one that rejects, and the mailbox goes on.
            return Promise.resolve()
              .then(() => inContext(() => work()))
              .then(resolve, (err: unknown) => reject(err));
          });
        });
      },
      spawn(work: Effect.Effect<void>): Promise<void> {
        if (stopped) return Promise.reject(new Error("connection group stopped"));
        const running = runtime.runFork(work);
        spawned.add(running);
        return new Promise<void>((resolve, reject) => {
          running.addObserver((exit) => {
            spawned.delete(running);
            if (Exit.isSuccess(exit)) resolve();
            else reject(Cause.squash(exit.cause));
          });
        });
      },
      async stop(): Promise<void> {
        stopped = true;
        await runtime.runPromise(
          Effect.andThen(Fiber.interruptAll([...spawned]), Fiber.interrupt(fiber)),
        );
        for (const reject of queued) reject(new Error("connection group stopped"));
        queued.clear();
      },
    };
  }
}
