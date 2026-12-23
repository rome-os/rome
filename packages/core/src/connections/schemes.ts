// Connection authentication schemes. Vocabulary: docs/design/connections.md.
// `pasted` is for a credential the guardian pastes in a kind's setup;
// `romeCloudOAuth` is the Rome Cloud-brokered OAuth scheme (GitHub/Slack).

import { Effect } from "effect";
import { CredentialRejected, RenewalUnavailable } from "./errors.js";
import type { AuthScheme, Credential, SecretRecord } from "./types.js";

/** The renewal of a credential only the guardian can replace: a pasted token,
 *  a paired or signed-in session, an app's approval. */
export const guardianOnly: AuthScheme["renew"] = () =>
  Effect.fail(new CredentialRejected({ cause: new Error("the platform asks for a new sign-in") }));

/** A credential the guardian pasted in the kind's setup, such as a bot
 *  token. */
export function pasted(setup?: AuthScheme["setup"]): AuthScheme {
  return {
    ...(setup ? { setup } : {}),
    renew: guardianOnly,
  };
}

/**
 * Rome Cloud-brokered OAuth. The guardian delegates access
 * by clicking Connect; Rome Cloud runs the provider authorization and returns a
 * single-use handoff the instance redeems for an `OAuthTokenBundle`. The bundle's
 * `accessToken` (and any `refreshToken`) lands in the grant material as a flat
 * record.
 *
 * Grant is route-driven, exactly like WhatsApp pairing: the OAuth round-trip
 * runs in the browser + the `/oauth/{provider}/start` → `/oauth/redeem` routes,
 * which finish the flow through the registry's `giveGrant`.
 *
 * `renew()`: when the provider is wired with `refresh` and the credential carries
 * a refresh token, Rome Cloud runs the provider's refresh (it holds the client
 * secret) and the renewed credential replaces this one. Otherwise the bundle can
 * only be re-authorized by the guardian, and the renewal is refused.
 * A token whose `expiresAt` is `"never"`, as Slack's, reaches `renew()` only once
 * the provider refused it. GitHub's own service asks GitHub again first.
 */
export function romeCloudOAuth(opts: {
  /** Exchange a refresh token for a renewed credential through Rome Cloud.
   *  Rejects with `CredentialRejected` when the provider refused it. */
  refresh?: (refreshToken: string) => Promise<Credential>;
}): AuthScheme {
  return {
    renew(cred) {
      const { refresh } = opts;
      const { refreshToken } = cred.material;
      // Without a refresh path, a stale or refused bundle can only be replaced by
      // the guardian reconnecting.
      if (!refresh || !refreshToken) return guardianOnly(cred);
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
    },
  };
}

/** The flat grant-material shape a `romeCloudOAuth` credential carries — the
 *  `OAuthTokenBundle`'s token fields as a `SecretRecord`. Optional keys are
 *  simply absent when the bundle didn't carry them. */
export interface RomeCloudOAuthMaterial extends SecretRecord {
  accessToken: string;
}
