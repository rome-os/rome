// What Rome keeps of a sign-in to a remote MCP server, and how it is renewed.

import {
  discoverAuthorizationServerMetadata,
  OAuthError,
  OAuthErrorCode,
  type OAuthClientInformationMixed,
  type OAuthTokens,
  refreshAuthorization,
} from "@modelcontextprotocol/client";
import { Clock, Effect } from "effect";
import { CredentialRejected, RenewalUnavailable } from "../errors.js";
import { guardianOnly } from "../schemes.js";
import type { ServiceAdapter } from "../service-adapter.js";
import type { Credential, SecretRecord } from "../types.js";
import { fetchUntil } from "./server.js";

/** Rome's registration at the authorization server that gave the tokens. */
export interface Registration {
  issuer: string;
  client: OAuthClientInformationMixed;
  /** What the tokens are for, as the MCP server names itself. */
  resource?: string;
}

/** The token each request carries, absent at a server that asks for none. */
export const tokenOf = ({ material }: Credential): string | undefined =>
  material.accessToken || undefined;

/** The credential of a server without a sign-in, or with a key. */
export const keyCredential = (key?: string): Credential => ({
  material: key ? { accessToken: key } : {},
  expiresAt: "never",
});

export const oauthCredential = (
  tokens: OAuthTokens,
  { issuer, client, resource }: Registration,
): Effect.Effect<Credential> =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    const { access_token: accessToken, refresh_token: refreshToken, expires_in: seconds } = tokens;
    const method =
      "token_endpoint_auth_method" in client ? client.token_endpoint_auth_method : undefined;
    const material: SecretRecord = {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      issuer,
      clientId: client.client_id,
      ...(client.client_secret ? { clientSecret: client.client_secret } : {}),
      ...(method ? { clientAuthMethod: method } : {}),
      ...(resource ? { resource } : {}),
    };
    return {
      material,
      // Without a refresh token a renewal ahead of the expiry can only break the
      // connection early, so the token is used until the server refuses it.
      expiresAt: refreshToken && seconds !== undefined ? new Date(now + seconds * 1000) : "never",
    };
  });

/** What an authorization server answers once only a new sign-in helps. */
const ENDED: ReadonlySet<string> = new Set([
  OAuthErrorCode.InvalidGrant,
  OAuthErrorCode.InvalidClient,
  OAuthErrorCode.UnauthorizedClient,
]);

export const renewAccess: ServiceAdapter["renewAccess"] = (_address, credential) => {
  const { refreshToken, issuer, clientId, clientSecret, clientAuthMethod, resource } =
    credential.material;
  if (!refreshToken || !issuer || !clientId) return guardianOnly(credential);
  const client: OAuthClientInformationMixed = {
    client_id: clientId,
    ...(clientSecret ? { client_secret: clientSecret } : {}),
    ...(clientAuthMethod ? { token_endpoint_auth_method: clientAuthMethod } : {}),
  };
  return Effect.tryPromise({
    try: async (signal) => {
      const fetchFn = fetchUntil(signal);
      const metadata = await discoverAuthorizationServerMetadata(issuer, { fetchFn });
      if (!metadata) throw new Error("the authorization server does not describe itself");
      return refreshAuthorization(issuer, {
        metadata,
        clientInformation: client,
        refreshToken,
        resource,
        fetchFn,
      });
    },
    catch: (error) => {
      const { host } = new URL(issuer);
      const code = error instanceof OAuthError ? error.code : undefined;
      return code !== undefined && ENDED.has(code)
        ? new CredentialRejected({ cause: new Error(`${host} ended the sign-in (${code})`) })
        : new RenewalUnavailable({
            message: `${host} did not renew the sign-in${code ? ` (${code})` : ""}`,
          });
    },
  }).pipe(Effect.flatMap((tokens) => oauthCredential(tokens, { issuer, client, resource })));
};
