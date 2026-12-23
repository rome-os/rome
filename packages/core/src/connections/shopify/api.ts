import { Effect } from "effect";
import { z } from "zod";
import { type ConnectorTool, toolData, toolError, type ToolResult } from "../connectors/tool.js";
import { CredentialRejected } from "../errors.js";
import { type HttpCall, httpCallSchema, type HttpResponse, sendHttpCall } from "../http-call.js";
import { normalizeShopifyShopDomain } from "../oauth/oauth-providers.js";
import type { Actor, Credential, ProfileRecord } from "../types.js";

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

export const SHOPIFY_TOOLS: readonly ConnectorTool[] = [
  {
    name: "call",
    description:
      "Call this store's GraphQL Admin API: POST /admin/api/<version>/graphql.json with a { query, variables } body. Other paths, methods and stores are refused. A response with GraphQL errors or userErrors is an error.",
    annotations: { readOnlyHint: false },
    inputSchema: z.toJSONSchema(httpCallSchema),
  },
];

const refused = (reason: string) => ({
  ok: false as const,
  error: `Refusing to proxy: ${reason}`,
});

/** Pin a call to the connected store: a store's token opens only that store. */
function toStore(call: HttpCall, profile: ProfileRecord) {
  const shop = typeof profile.login === "string" ? profile.login : "";
  if (!shop) return refused("the Shopify connection doesn't name its store. Reconnect Shopify.");
  const path = call.path.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path))
    return refused(`path "${path}" looks like a full URL — pass only the path.`);
  if (!path.startsWith("/"))
    return refused(
      `path must be a relative path beginning with "/", e.g. "/admin/api/2026-10/graphql.json"; got "${path}".`,
    );
  const host = call.host
    ?.trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
  if (host !== undefined && host !== shop)
    return refused(
      `the connected Shopify store is ${shop}, not ${host}. Omit "host" to call the connected store.`,
    );
  const input = { ...call, path, host: shop };
  const notGraphql = shopifyGraphqlOnlyRejection(input);
  return notGraphql ? refused(`${notGraphql}.`) : { ok: true as const, input };
}

/** Runs `name` on the store `profile` names, which `request` sends to. */
function callShopifyTool(
  name: string,
  args: Record<string, unknown>,
  profile: ProfileRecord,
  request: (call: HttpCall) => Effect.Effect<HttpResponse, Error>,
): Effect.Effect<ToolResult, Error> {
  if (name !== "call") return Effect.succeed(toolError(`Shopify has no tool ${name}.`));
  const parsed = httpCallSchema.safeParse(args);
  if (!parsed.success) return Effect.succeed(toolError("Invalid Shopify call."));
  const target = toStore(parsed.data, profile);
  if (!target.ok) return Effect.succeed(toolError(target.error));
  const call = target.input;
  return Effect.map(request(call), (response) => {
    const { status, data } = response;
    const said = (what: string, answer: string) =>
      toolError(
        `shopify API returned ${what} for ${call.method} ${shopifyEndpoint(call)}: ${answer}`,
      );
    if (status < 200 || status >= 300) return said(String(status), JSON.stringify(data));
    const graphqlError = shopifyGraphqlError(data);
    return graphqlError ? said("errors", graphqlError) : toolData(response);
  });
}

/** A Core-only Actor: no appAccess and no token file. Its token goes only to
 *  the GraphQL Admin API of the `.myshopify.com` store a call names. */
export function createShopifyActor(credential: Credential): Actor {
  const request = Effect.fnUntraced(function* (call: HttpCall) {
    if (!call.host || normalizeShopifyShopDomain(call.host) !== call.host)
      return yield* Effect.fail(new Error("A Shopify call must name its store."));
    const rejection = shopifyGraphqlOnlyRejection(call);
    if (rejection) return yield* Effect.fail(new Error(rejection));
    const token = credential.material.accessToken?.trim();
    if (!token) return yield* Effect.fail(new Error("Shopify access token is unavailable."));

    const url = new URL(shopifyEndpoint(call));
    if (url.host !== call.host)
      return yield* Effect.fail(new Error("The path leaves the store."));
    const response = yield* Effect.tryPromise({
      try: () =>
        sendHttpCall(url, call, {
          defaults: { Accept: "application/json", "User-Agent": "rome-connector" },
          fixed: { Authorization: null, "X-Shopify-Access-Token": token },
          timeoutMs: REQUEST_TIMEOUT_MS,
          // fetch keeps custom headers across a cross-origin redirect, and a merchant
          // can define redirects, so following one could carry the token off the store.
          redirect: "manual",
        }),
      catch: (error) => error as Error,
    });
    // Starts a renewal, which finds out whether the store's access ended.
    if (response.status === 401)
      return yield* Effect.fail(
        new CredentialRejected({ cause: new Error(JSON.stringify(response.data)) }),
      );
    return response;
  });
  return {
    operations: () => [],
    invoke: () => Effect.fail(new Error("Unsupported Shopify operation.")),
    callTool: (name, args, account) => callShopifyTool(name, args, account, request),
  };
}
