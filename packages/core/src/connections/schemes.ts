// Connection authentication schemes. Vocabulary: docs/design/connections.md.
// `pasted` is for a credential the guardian pastes in a kind's setup;
// `romeCloudOAuth` is the Rome Cloud-brokered OAuth scheme (GitHub/Slack).

import type { AuthScheme, Credential, SecretRecord } from "./types.js";

/** A credential the guardian pasted in the kind's setup, such as a bot
 *  token. Only the guardian can give a new one, so `renew` answers
 *  "needs-fix". */
export function pasted(setup?: AuthScheme["setup"]): AuthScheme {
  return {
    ...(setup ? { setup } : {}),
    async renew(): Promise<Credential | "needs-fix"> {
      return "needs-fix";
    },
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
 * only be re-authorized by the guardian, and `renew()` answers "needs-fix".
 * GitHub and Slack tokens don't expire, so a token whose `expiresAt` is `"never"`
 * never reaches `renew()` at all.
 */
export function romeCloudOAuth(opts: {
  provider: string;
  /** Exchange a refresh token for a renewed credential through Rome Cloud. */
  refresh?: (refreshToken: string) => Promise<Credential>;
}): AuthScheme {
  return {
    async renew(cred: Credential): Promise<Credential | "needs-fix"> {
      const refreshToken =
        typeof cred.material === "function" ? undefined : cred.material.refreshToken;
      // Without a refresh path, a stale or refused bundle can only be replaced by
      // the guardian reconnecting.
      if (!opts.refresh || !refreshToken) return "needs-fix";
      return opts.refresh(refreshToken);
    },
  };
}

/** The flat grant-material shape a `romeCloudOAuth` credential carries — the
 *  `OAuthTokenBundle`'s token fields as a `SecretRecord`. Optional keys are
 *  simply absent when the bundle didn't carry them. */
export interface RomeCloudOAuthMaterial extends SecretRecord {
  accessToken: string;
}
