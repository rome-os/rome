// Ways to renew a credential. Vocabulary: docs/design/connections.md.

import { Effect } from "effect";
import { CredentialRejected, RenewalUnavailable } from "./errors.js";
import type { Service } from "./service-adapter.js";
import type { Credential, SecretRecord } from "./types.js";

/** The renewal of a credential only the guardian can replace: a pasted token,
 *  a paired or signed-in session, an app's approval. */
export const guardianOnly = (): Effect.Effect<never, CredentialRejected> =>
  Effect.fail(new CredentialRejected({ cause: new Error("the platform asks for a new sign-in") }));

/**
 * The renewal of a sign-in that Rome Cloud brokered. With `refresh`, Rome Cloud runs the
 * provider's refresh, as it holds the client secret. `refresh` rejects with
 * `CredentialRejected` when the provider refused it. Without it, or without a refresh token,
 * only the guardian can give a new credential.
 *
 * A credential that never expires comes here only once the provider refused it.
 */
export const renewThroughRomeCloud =
  (refresh?: (refreshToken: string) => Promise<Credential>): Service["renew"] =>
  ({ credential }) => {
    const { refreshToken } = credential.material;
    if (!refresh || !refreshToken) return guardianOnly();
    return Effect.tryPromise({
      try: () => refresh(refreshToken),
      catch: (cause) =>
        cause instanceof CredentialRejected
          ? cause
          : new RenewalUnavailable({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
    });
  };

/** The flat grant-material shape a credential of Rome Cloud carries — the
 *  `OAuthTokenBundle`'s token fields as a `SecretRecord`. Optional keys are
 *  simply absent when the bundle didn't carry them. */
export interface RomeCloudOAuthMaterial extends SecretRecord {
  accessToken: string;
}
