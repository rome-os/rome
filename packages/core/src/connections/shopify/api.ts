import { z } from "zod";
import { CredentialRejected } from "../errors.js";
import { normalizeShopifyShopDomain } from "../oauth/oauth-providers.js";
import type { Actor, Credential } from "../types.js";

const REQUEST_TIMEOUT_MS = 30_000;

export const shopifyCallSchema = z
  .object({
    path: z.string(),
    method: z.enum(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"]),
    /** The connected store when absent. */
    host: z.string().optional(),
    query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    body: z.unknown().optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type ShopifyCall = z.infer<typeof shopifyCallSchema>;

export interface ShopifyResponse {
  status: number;
  data: unknown;
  headers: Record<string, string>;
}

export function shopifyEndpoint({ host, path }: ShopifyCall): string {
  return `https://${host}${path}`;
}

/** The GraphQL Admin API endpoint of a store: `/admin/api/<version>/graphql.json`,
 *  where the version is a release like `2026-10` or `unstable`. */
const GRAPHQL_ADMIN_PATH = /^\/admin\/api\/(?:\d{4}-\d{2}|unstable)\/graphql\.json$/;

/**
 * Why a call may not go to the store's Admin API, or null when it may. Shopify
 * requires a new public app to use the GraphQL Admin API only.
 */
export function shopifyGraphqlOnlyRejection(call: ShopifyCall): string | null {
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
  const request = async (call: ShopifyCall): Promise<ShopifyResponse> => {
    if (!call.host || normalizeShopifyShopDomain(call.host) !== call.host)
      throw new Error("The call names no Shopify store.");
    const rejection = shopifyGraphqlOnlyRejection(call);
    if (rejection) throw new Error(rejection);
    const token = credential.material.accessToken?.trim();
    if (!token) throw new Error("Shopify access token is unavailable.");

    const url = new URL(shopifyEndpoint(call));
    if (url.host !== call.host) throw new Error("The path leaves the store.");
    for (const [name, value] of Object.entries(call.query ?? {})) {
      url.searchParams.set(name, String(value));
    }
    const headers = new Headers({ Accept: "application/json", "User-Agent": "rome-connector" });
    const text = typeof call.body === "string";
    if (call.body !== undefined && !text) headers.set("Content-Type", "application/json");
    for (const [name, value] of Object.entries(call.headers ?? {})) headers.set(name, value);
    // Set the credential last, so a caller's `headers` can't override it.
    headers.delete("Authorization");
    headers.set("X-Shopify-Access-Token", token);

    const response = await fetch(url, {
      method: call.method,
      headers,
      body: text ? (call.body as string) : JSON.stringify(call.body),
      // fetch keeps custom headers across a cross-origin redirect, and a merchant
      // can define redirects, so following one could carry the token off the store.
      redirect: "manual",
      // A call already sent finishes across a credential renewal: it may be a mutation.
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await response.text();
    let data: unknown = body;
    if (body && (response.headers.get("content-type") ?? "").includes("application/json")) {
      try {
        data = JSON.parse(body);
      } catch {
        // A body that isn't the JSON it claims to be goes back as text.
      }
    }
    // Starts a renewal, which finds out whether the store's access ended.
    if (response.status === 401)
      throw new CredentialRejected({ cause: new Error(JSON.stringify(data)) });
    return {
      status: response.status,
      data,
      headers: Object.fromEntries(response.headers.entries()),
    };
  };
  return {
    operations: () => [
      {
        name: "call",
        description: "Call the connected store's GraphQL Admin API.",
        inputSchema: z.toJSONSchema(shopifyCallSchema),
      },
    ],
    async invoke({ operation, input }) {
      if (operation === "call") return request(shopifyCallSchema.parse(input));
      throw new Error("Unsupported Shopify operation.");
    },
  };
}
