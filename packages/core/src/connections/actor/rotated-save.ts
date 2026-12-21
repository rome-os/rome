// Saving material a capability rotated, as it runs beside the mailbox: tried
// again until it lands.

import { Effect, Result } from "effect";

/** Runs `save`, the turn that saves rotated material, until it lands. The
 *  platform has already retired the old material, so a failed save cannot
 *  count as nothing happened. Waits `baseMs` before the second try, twice
 *  that before the third, and so on, never more than `maxMs`; `failed` hears
 *  each failure. `onWake` subscribes a wait to being woken, as when Rome
 *  starts to stop: the save is tried at once. While
 *  `hurried`, every wait is `baseMs`, so a stop with its time limit still
 *  tries again. Ends only once a save lands, or when Rome stops and
 *  interrupts it. */
export function saveUntilLanded(
  save: () => Promise<void>,
  backoff: { baseMs: number; maxMs: number },
  failed: (error: unknown) => void,
  onWake: (wake: () => void) => () => void,
  hurried: () => boolean,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    let delayMs = backoff.baseMs;
    for (;;) {
      const tried = yield* Effect.result(Effect.tryPromise({ try: save, catch: (error) => error }));
      if (!Result.isFailure(tried)) return;
      failed(tried.failure);
      yield* Effect.race(
        Effect.sleep(hurried() ? backoff.baseMs : delayMs),
        // Unsubscribed when the timer wins, so no waiter outlives its wait.
        Effect.callback<void>((resume) => Effect.sync(onWake(() => resume(Effect.void)))),
      );
      delayMs = Math.min(delayMs * 2, backoff.maxMs);
    }
  });
}
