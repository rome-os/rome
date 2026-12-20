// One connection group's mailbox and the fiber that handles it. Design:
// ./README.md. Nothing outside connections/ sees this file or its Effect types.

import { type Cause, Effect, Fiber, type ManagedRuntime, Queue } from "effect";

/** What a handler may do besides changing the group's state. */
export interface ActorContext<E> {
  /** Run `work` beside the mailbox and post the event it ends with. The work
   *  is interrupted when the actor stops. */
  spawn(work: Effect.Effect<E>): Effect.Effect<void>;
}

export interface GroupActor<E> {
  /** Queue an event. Events are handled one at a time, in the order posted,
   *  and a handler never overlaps another. */
  post(event: E): void;
  /** Stop handling events and interrupt the work handlers spawned. Answers
   *  the events still queued, which no handler will see, so their senders can
   *  be told. */
  stop(): Promise<E[]>;
}

/** Start an actor whose handler runs one event at a time. A handler that
 *  fails or dies is reported to `onDefect`, and the next event is handled. */
export function startGroupActor<E>(
  runtime: ManagedRuntime.ManagedRuntime<never, never>,
  handle: (event: E, ctx: ActorContext<E>) => Effect.Effect<void>,
  onDefect: (cause: Cause.Cause<unknown>) => void,
): GroupActor<E> {
  const mailbox = runtime.runSync(Queue.unbounded<E>());
  // Spawned work forks from the loop fiber, so it is the loop's child and
  // ends with it.
  const ctx: ActorContext<E> = {
    spawn: (work) =>
      Effect.asVoid(Effect.forkChild(Effect.flatMap(work, (event) => Queue.offer(mailbox, event)))),
  };
  const loop = Effect.forever(
    Effect.flatMap(Queue.take(mailbox), (event) =>
      // Suspended, so a handler that throws before it returns an Effect is
      // reported like one that fails.
      Effect.catchCause(
        Effect.suspend(() => handle(event, ctx)),
        (cause) => Effect.sync(() => onDefect(cause)),
      ),
    ),
  );
  const fiber = runtime.runFork(loop);
  return {
    post: (event) => {
      Queue.offerUnsafe(mailbox, event);
    },
    stop: () => runtime.runPromise(Effect.andThen(Fiber.interrupt(fiber), Queue.clear(mailbox))),
  };
}
