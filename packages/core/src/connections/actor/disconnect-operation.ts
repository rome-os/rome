// A kind's disconnect operation, as it runs beside the mailbox: a limited
// number of tries, then done, with why the platform may still hold access.

import { Effect, Schedule } from "effect";
import { NotTakenBack } from "../errors.js";

/** Tries again this many times after a try fails, waiting the first wait,
 *  then twice it. */
const RETRIES = 2;
/** How long one try may take. */
const TRY_LIMIT_MS = 6_000;

/** Runs `takeBack`, the kind's disconnect operation, until a try succeeds:
 *  the platform holds nothing of Rome's any more, whether this try took it
 *  back or it was already gone. A try that fails, throws or runs out of time
 *  is told to `failed`, and tried again after `firstWaitMs` (1 s in Rome: 1,
 *  then 2 s). Answers null once a try succeeds, else why the last one did
 *  not. */
export function disconnectOperation(
  takeBack: Effect.Effect<void, NotTakenBack>,
  firstWaitMs: number,
  failed: (reason: string) => void,
): Effect.Effect<string | null> {
  return takeBack.pipe(
    Effect.timeoutOrElse({
      duration: TRY_LIMIT_MS,
      orElse: () =>
        Effect.fail(new NotTakenBack({ message: `no answer within ${TRY_LIMIT_MS / 1000}s` })),
    }),
    Effect.catchDefect((bug) =>
      Effect.fail(new NotTakenBack({ message: bug instanceof Error ? bug.message : String(bug) })),
    ),
    Effect.tapError((error) => Effect.sync(() => failed(error.message))),
    Effect.retry({ schedule: Schedule.exponential(firstWaitMs), times: RETRIES }),
    Effect.match({
      onSuccess: () => null,
      // An empty reason still says the take-back failed.
      onFailure: (error) => error.message || "the service gave no reason",
    }),
  );
}
