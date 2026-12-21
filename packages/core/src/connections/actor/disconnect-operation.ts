// A kind's disconnect operation, as it runs beside the mailbox: a limited
// number of tries, then done, with why the platform may still hold access.

import { Effect, Schedule } from "effect";

/** Tries again this many times after a try fails, waiting the first wait,
 *  then twice it. */
const RETRIES = 2;

/** Runs `attempt`, one try of the kind's disconnect operation. A try answers
 *  null when the platform holds nothing of Rome's any more, whether this try
 *  took it back or it was already gone, and otherwise why not. A failed try
 *  is tried again after `firstWaitMs` (1 s in Rome: 1, then 2 s). Answers
 *  null once a try succeeds, else the last try's reason. */
export function disconnectOperation(
  attempt: () => Promise<string | null>,
  firstWaitMs: number,
): Effect.Effect<string | null> {
  const once = Effect.flatMap(Effect.promise(attempt), (reason) =>
    reason === null ? Effect.succeed(null) : Effect.fail(reason),
  );
  return once.pipe(
    Effect.retry({ schedule: Schedule.exponential(firstWaitMs), times: RETRIES }),
    Effect.catch((reason: string) => Effect.succeed(reason)),
  );
}
