// Saving material a capability rotated, as it runs beside the mailbox: tried
// again until it lands.

import { Duration, Effect, Schedule } from "effect";

/** Runs `save`, the turn that saves rotated material, until it lands. The
 *  platform has already retired the old material, so a failed save cannot
 *  count as nothing happened. Waits `baseMs` before the second try, twice
 *  that before the third, and so on, never more than `maxMs`; `failed` hears
 *  each failure. Ends only once a save lands, or when Rome stops and
 *  interrupts it. */
export function saveUntilLanded(
  save: () => Promise<void>,
  backoff: { baseMs: number; maxMs: number },
  failed: (error: unknown) => void,
): Effect.Effect<void> {
  const longest = Duration.millis(backoff.maxMs);
  return Effect.tryPromise({ try: save, catch: (error) => error }).pipe(
    Effect.tapError((error) => Effect.sync(() => failed(error))),
    Effect.retry({
      schedule: Schedule.exponential(backoff.baseMs).pipe(
        Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, longest))),
      ),
    }),
    Effect.orDie,
  );
}
