// One renewal of a connection's credential, as it runs beside the mailbox:
// the platform's answer, retried while the platform cannot answer.

import { Effect, Option, Schedule } from "effect";
import { CredentialRejected } from "../errors.js";
import type { Credential } from "../types.js";

export type RenewalOutcome =
  | { readonly answer: "renewed"; readonly credential: Credential }
  | { readonly answer: "refused"; readonly reason: string }
  | { readonly answer: "unavailable"; readonly reason: string };

/** Tries again this many times while the platform cannot answer, waiting
 *  the first wait, then twice it, then four times it. */
const RETRIES = 3;
/** A renewal that has no answer by then counts as unavailable. */
const ANSWER_LIMIT_MS = 30_000;

/** Runs `renew`, the kind's renewer, until the platform answers. Only a
 *  "needs-fix" answer or a thrown {@link CredentialRejected} is a refusal.
 *  Any other throw could not reach the platform, and is tried again after
 *  `firstWaitMs` (1 s in Rome: 1, 2, 4 s), while `wanted` holds. A renewal
 *  with no answer after the retries, or within 30 s, is unavailable. */
export function renewal(
  renew: () => Promise<Credential | "needs-fix">,
  firstWaitMs: number,
  wanted: () => boolean,
): Effect.Effect<RenewalOutcome> {
  const attempt = Effect.flatMap(
    // A renewer that throws before it returns a promise answers as one that
    // rejects.
    Effect.promise(() =>
      Promise.resolve()
        .then(renew)
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        ),
    ),
    (tried): Effect.Effect<RenewalOutcome, unknown> => {
      if (!("value" in tried)) {
        if (tried.error instanceof CredentialRejected) {
          return Effect.succeed({
            answer: "refused",
            reason: errMsg(tried.error.cause ?? tried.error),
          });
        }
        return Effect.fail(tried.error);
      }
      if (tried.value === "needs-fix") {
        return Effect.succeed({ answer: "refused", reason: "the platform asks for a new sign-in" });
      }
      return Effect.succeed({ answer: "renewed", credential: tried.value });
    },
  );
  return attempt.pipe(
    // Once nothing waits for the answer, no further request is made.
    Effect.retry({
      schedule: Schedule.exponential(firstWaitMs),
      times: RETRIES,
      while: () => wanted(),
    }),
    Effect.catch((err: unknown) =>
      Effect.succeed<RenewalOutcome>({ answer: "unavailable", reason: errMsg(err) }),
    ),
    Effect.timeoutOption(ANSWER_LIMIT_MS),
    Effect.map(
      Option.getOrElse(
        (): RenewalOutcome => ({
          answer: "unavailable",
          reason: `no answer within ${ANSWER_LIMIT_MS / 1000}s`,
        }),
      ),
    ),
  );
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
