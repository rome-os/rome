import { z } from "zod";
import { CredentialRejected } from "../errors.js";
import { type HttpCall, httpCallSchema, type HttpResponse, sendHttpCall } from "../http-call.js";
import { normalizeShopifyShopDomain } from "../oauth/oauth-providers.js";
import { promised } from "../promised.js";
import type { Actor, Credential } from "../types.js";

const REQUEST_TIMEOUT_MS = 30_000;

export function shopifyEndpoint({ host, path }: HttpCall): string {
  return `https://${host}${path}`;
}

/** The GraphQL Admin API endpoint of a store: `/admin/api/<version>/graphql.json`,
 *  where the version is a release like `2026-10` or `unstable`. */
const GRAPHQL_ADMIN_PATH = /^\/admin\/api\/(?:\d{4}-\d{2}|unstable)\/graphql\.json$/;

/**
 * Why a call may not go to the store's Admin API, or null when it may. Shopify
 * requires a new public app to use the GraphQL Admin API only.
 */
export function shopifyGraphqlOnlyRejection(call: HttpCall): string | null {
  // URL parsing resolves dot segments, so `/admin/api/2026-10/../products.json`
  // is checked as the path it reaches.
  const { pathname } = new URL(shopifyEndpoint(call));
  if (!GRAPHQL_ADMIN_PATH.test(pathname)) {
    return `Shopify calls go only to the GraphQL Admin API, POST /admin/api/<version>/graphql.json, not ${pathname}`;
  }
  if (call.method !== "POST") return `Shopify's GraphQL Admin API takes POST, not ${call.method}`;
  return null;
}

/**
 * The GraphQL failure in a 2xx Admin API response, or null. Shopify answers a
 * failed query (a syntax error, a missing scope, throttling) with HTTP 200 and a
 * top-level `errors` array, and a mutation it rejects (validation) with a
 * non-empty `userErrors` array in that mutation's payload, so a 200 alone isn't
 * success.
 */
export function shopifyGraphqlError(data: unknown): string | null {
  const errors = (data as { errors?: unknown } | null)?.errors;
  if (Array.isArray(errors) ? errors.length > 0 : errors != null) {
    return JSON.stringify(errors);
  }
  const fields = (data as { data?: unknown } | null)?.data;
  if (!fields || typeof fields !== "object") return null;
  const userErrors = Object.values(fields).flatMap((payload) => {
    const list = (payload as { userErrors?: unknown } | null)?.userErrors;
    return Array.isArray(list) ? list : [];
  });
  return userErrors.length > 0 ? JSON.stringify(userErrors) : null;
}

/** A Core-only Actor: no appAccess and no token file. Its token goes only to
 *  the GraphQL Admin API of the `.myshopify.com` store a call names. */
export function createShopifyActor(credential: Credential): Actor {
  const request = async (call: HttpCall): Promise<HttpResponse> => {
    if (!call.host || normalizeShopifyShopDomain(call.host) !== call.host)
      throw new Error("The call names no Shopify store.");
    const rejection = shopifyGraphqlOnlyRejection(call);
    if (rejection) throw new Error(rejection);
    const token = credential.material.accessToken?.trim();
    if (!token) throw new Error("Shopify access token is unavailable.");

    const url = new URL(shopifyEndpoint(call));
    if (url.host !== call.host) throw new Error("The path leaves the store.");
    const response = await sendHttpCall(url, call, {
      defaults: { Accept: "application/json", "User-Agent": "rome-connector" },
      fixed: { Authorization: null, "X-Shopify-Access-Token": token },
      timeoutMs: REQUEST_TIMEOUT_MS,
      // fetch keeps custom headers across a cross-origin redirect, and a merchant
      // can define redirects, so following one could carry the token off the store.
      redirect: "manual",
    });
    // Starts a renewal, which finds out whether the store's access ended.
    if (response.status === 401)
      throw new CredentialRejected({ cause: new Error(JSON.stringify(response.data)) });
    return response;
  };
  return {
    operations: () => [
      {
        name: "call",
        description: "Call the connected store's GraphQL Admin API.",
        inputSchema: z.toJSONSchema(httpCallSchema),
      },
    ],
    invoke: ({ operation, input }) =>
      promised(async () => {
        if (operation === "call") return request(httpCallSchema.parse(input));
        throw new Error("Unsupported Shopify operation.");
      }),
  };
}
