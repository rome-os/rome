import { Effect } from "effect";
import { callerOf, defineTool, toolData, toolError } from "../built-in-tool.js";
import { CredentialRejected } from "../errors.js";
import { exchange, httpCallSchema } from "../http-call.js";
import { normalizeShopifyShopDomain } from "../oauth/oauth-providers.js";
import { followNothing, type ServiceAdapter } from "../service-adapter.js";

const REQUEST_TIMEOUT_MS = 30_000;

/** The GraphQL Admin API endpoint of a store: `/admin/api/<version>/graphql.json`,
 *  where the version is a release like `2026-10` or `unstable`. */
const GRAPHQL_ADMIN_PATH = /^\/admin\/api\/(?:\d{4}-\d{2}|unstable)\/graphql\.json$/;

/** One store, and the token that opens only that store. */
interface Store {
  domain: string;
  token: string;
}

/** The address of `path` on the store, or why the token may not go there.
 *  Shopify requires a new public app to use the GraphQL Admin API only. */
function endpointOf({ domain }: Store, method: string, path: string): URL | string {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path))
    return `path "${path}" looks like a full URL — pass only the path.`;
  if (!path.startsWith("/"))
    return `path must be a relative path beginning with "/", e.g. "/admin/api/2026-10/graphql.json"; got "${path}".`;
  // URL parsing resolves dot segments, so `/admin/api/2026-10/../products.json`
  // is checked as the path it reaches.
  const url = new URL(`https://${domain}${path}`);
  if (url.host !== domain || !GRAPHQL_ADMIN_PATH.test(url.pathname))
    return `Shopify calls go only to the GraphQL Admin API, POST /admin/api/<version>/graphql.json, not ${url.pathname}.`;
  if (method !== "POST") return `Shopify's GraphQL Admin API takes POST, not ${method}.`;
  return url;
}

/**
 * The GraphQL failure in a 2xx Admin API response, or null. Shopify answers a
 * failed query (a syntax error, a missing scope, throttling) with HTTP 200 and a
 * top-level `errors` array, and a mutation it rejects (validation) with a
 * non-empty `userErrors` array in that mutation's payload, so a 200 alone isn't
 * success.
 */
function graphqlErrorOf(data: unknown): string | null {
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

const call = defineTool({
  name: "call",
  description:
    "Call this store's GraphQL Admin API: POST /admin/api/<version>/graphql.json, such as version 2026-10, with a { query, variables } body. Rome may read and update products and inventory, and read orders. Shopify answers anything else with an access error. Other paths and methods are refused. A response with GraphQL errors or userErrors is an error.",
  annotations: { readOnlyHint: false },
  input: httpCallSchema.omit({ host: true }),
  run: Effect.fnUntraced(function* (store: Store, input) {
    if (!store.token || normalizeShopifyShopDomain(store.domain) !== store.domain)
      return toolError("The Shopify connection has no store or no token. Reconnect Shopify.");
    const url = endpointOf(store, input.method, input.path.trim());
    if (typeof url === "string") return toolError(`Refusing to proxy: ${url}`);
    const answer = yield* exchange(url, input, {
      defaults: { Accept: "application/json", "User-Agent": "rome-connector" },
      fixed: { Authorization: null, "X-Shopify-Access-Token": store.token },
      timeoutMs: REQUEST_TIMEOUT_MS,
      // fetch keeps custom headers across a cross-origin redirect, and a merchant
      // can define redirects, so following one could carry the token off the store.
      redirect: "manual",
    }).pipe(Effect.catchTag("NotSent", ({ message }) => Effect.succeed({ notSent: message })));
    if ("notSent" in answer)
      return toolError(`The call was not sent to Shopify: ${answer.notSent}.`);
    const { status, data } = answer;
    // Starts a renewal, which finds out whether the store's access ended.
    if (status === 401)
      return yield* Effect.fail(new CredentialRejected({ cause: new Error(JSON.stringify(data)) }));
    const refused = (what: string, why: string) =>
      toolError(`shopify API returned ${what} for ${input.method} ${url}: ${why}`);
    if (status < 200 || status >= 300) return refused(String(status), JSON.stringify(data));
    const graphqlError = graphqlErrorOf(data);
    return graphqlError ? refused("errors", graphqlError) : toolData(answer);
  }),
});

const tools = [call];

/** A store's token stays in Core and goes only to that store's GraphQL Admin API. */
export const shopify = (
  access: Pick<ServiceAdapter, "requestAccess" | "renewAccess">,
): ServiceAdapter => ({
  ...access,
  tools: () => tools,
  events: () => [],
  createClient: (address, credential) => ({
    callTool: callerOf(tools, {
      domain: address.replace("https://", ""),
      token: credential.material.accessToken?.trim() ?? "",
    }),
    followEvents: followNothing,
    close: Effect.void,
  }),
});
