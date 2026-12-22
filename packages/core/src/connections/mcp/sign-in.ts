// Signing in to a remote MCP server with OAuth: Rome registers itself with the
// server's authorization server (RFC 7591), sends the guardian to its page, and
// exchanges the code that comes back. Refreshing needs no guardian.

import { randomBytes } from "node:crypto";
import {
  auth,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type { Credential } from "../types.js";

/** What a refresh needs beside the refresh token. */
interface Registration {
  discovery: OAuthDiscoveryState;
  client: StoredOAuthClientInformation;
}

/** Rome's web server replaces the global `Response`, and the SDK reads an
 *  error's body only from an instance of the global one. Without this every
 *  refusal reads as an outage, and Rome never asks for a new sign-in. */
const fetchFn: typeof fetch = async (input, init) => {
  const { body, status, statusText, headers } = await fetch(input, init);
  return new Response(body, { status, statusText, headers });
};

const FULL_MINUTE_MS = 60_000;

function credentialOf(url: string, registration: Registration, tokens: StoredOAuthTokens) {
  return {
    material: {
      url,
      token: tokens.access_token,
      ...(tokens.refresh_token ? { refreshToken: tokens.refresh_token } : {}),
      registration: JSON.stringify(registration),
    },
    expiresAt: tokens.expires_in
      ? new Date(Date.now() + tokens.expires_in * 1000 - FULL_MINUTE_MS)
      : ("never" as const),
  } satisfies Credential;
}

/** One sign-in: `begin` answers the page to send the guardian to, `finish`
 *  takes what came back. */
export function mcpSignIn(url: string, callbackUrl: string) {
  let discovery: OAuthDiscoveryState | undefined;
  let client: StoredOAuthClientInformation | undefined;
  let tokens: StoredOAuthTokens | undefined;
  let verifier = "";
  let page: URL | undefined;
  const provider: OAuthClientProvider = {
    redirectUrl: callbackUrl,
    clientMetadata: {
      client_name: "Rome",
      redirect_uris: [callbackUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    state: () => randomBytes(24).toString("base64url"),
    discoveryState: () => discovery,
    saveDiscoveryState: (state) => {
      discovery = state;
    },
    clientInformation: () => client,
    saveClientInformation: (saved) => {
      client = saved;
    },
    tokens: () => tokens,
    saveTokens: (saved) => {
      tokens = saved;
    },
    saveCodeVerifier: (saved) => {
      verifier = saved;
    },
    codeVerifier: () => verifier,
    redirectToAuthorization: (to) => {
      page = to;
    },
  };
  return {
    async begin(): Promise<string> {
      await auth(provider, { serverUrl: url, fetchFn });
      if (!page) throw new Error("The server named no sign-in page.");
      return page.href;
    },
    async finish(code: string, iss?: string): Promise<Credential> {
      await auth(provider, {
        serverUrl: url,
        authorizationCode: code,
        fetchFn,
        ...(iss ? { iss } : {}),
      });
      if (!tokens || !discovery || !client) throw new Error("The server gave no access.");
      return credentialOf(url, { discovery, client }, tokens);
    },
  };
}

/** The answers that only a new sign-in can change. */
const REFUSALS: readonly string[] = [
  OAuthErrorCode.InvalidGrant,
  OAuthErrorCode.InvalidClient,
  OAuthErrorCode.UnauthorizedClient,
];

/** A new access token, or "needs-fix" when only the guardian can get one. */
export async function renewMcp({ material }: Credential): Promise<Credential | "needs-fix"> {
  const { url, refreshToken, registration: stored } = material;
  if (!url || !refreshToken || !stored) return "needs-fix";
  const registration = JSON.parse(stored) as Registration;
  const { discovery, client } = registration;
  try {
    const tokens = await refreshAuthorization(discovery.authorizationServerUrl, {
      metadata: discovery.authorizationServerMetadata,
      clientInformation: client,
      refreshToken,
      fetchFn,
      ...(discovery.resourceMetadata
        ? { resource: new URL(discovery.resourceMetadata.resource) }
        : {}),
    });
    return credentialOf(url, registration, { refresh_token: refreshToken, ...tokens });
  } catch (error) {
    if (error instanceof OAuthError && REFUSALS.includes(error.code)) return "needs-fix";
    throw error;
  }
}
