import { Cause, Effect } from "effect";

/** Answers whatever `self` fails with, a bug included, and lets an interrupt
 *  through: for work in the background that must outlive one bad answer. */
export function catchFailure<A2, E2, R2>(
  answer: (error: unknown) => Effect.Effect<A2, E2, R2>,
): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A | A2, E2, R | R2> {
  return Effect.catchCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.failCause(cause as Cause.Cause<never>)
      : answer(Cause.squash(cause)),
  );
}
