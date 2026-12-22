import { z } from "zod";
import { connectionRequiredError } from "../connection-required.js";
import { CredentialRejected } from "../errors.js";
import { type ConnectionTool, parseWith } from "../tool.js";
import {
  type ShopifyCall,
  shopifyCallSchema,
  shopifyEndpoint,
  shopifyGraphqlError,
  shopifyGraphqlOnlyRejection,
  type ShopifyResponse,
} from "./api.js";

const refused = (reason: string) => ({
  ok: false as const,
  error: `Refusing to proxy: ${reason}`,
});

/** Pin a call to the connected store: a store's token opens only that store. */
function toStore(call: ShopifyCall, profile: Record<string, unknown> | undefined) {
  const shop = typeof profile?.login === "string" ? profile.login : "";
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

const refusal = (status: number, call: ShopifyCall, answer: string) =>
  `shopify API returned ${status} for ${call.method} ${shopifyEndpoint(call)}: ${answer}`;

const callTool: ConnectionTool<ShopifyCall> = {
  service: {
    kind: "shopify",
    label: "Shopify",
    code: "shopify",
    notConnected: connectionRequiredError("shopify_not_connected", {
      kind: "shopify",
      service: "Shopify",
      state: "not_connected",
      connect: "connect_service",
    }),
    ambiguous:
      "shopify_connection_ambiguous: More than one Shopify store is connected. Keep one in Settings → Connections.",
  },
  name: "system:call_shopify",
  description:
    "Call the connected Shopify store's GraphQL Admin API: POST /admin/api/<version>/graphql.json with a { query, variables } body. Other paths, methods and stores are refused. A response with GraphQL errors or userErrors is an error.",
  annotations: { readOnlyHint: false },
  // Agents reach it through connector:connector_proxy.
  visibility: "explicit",
  operation: "call",
  inputSchema: z.toJSONSchema(shopifyCallSchema),
  parse: parseWith(shopifyCallSchema, "Invalid Shopify call."),
  forAccount: toStore,
  reply(result, call) {
    const { status, data } = result as ShopifyResponse;
    if (status < 200 || status >= 300)
      return { status: "error", error: refusal(status, call, JSON.stringify(data)) };
    const graphqlError = shopifyGraphqlError(data);
    if (graphqlError)
      return {
        status: "error",
        error: `shopify API returned errors for ${call.method} ${shopifyEndpoint(call)}: ${graphqlError}`,
      };
    return { status: "ok", data: result };
  },
  failed(error, call) {
    if (error instanceof CredentialRejected)
      return refusal(401, call, (error.cause as Error).message);
    if (error instanceof Error && error.name === "TimeoutError")
      return "Shopify proxy call failed: the store did not answer within 30 seconds. A mutation's outcome is unknown: check the store before retrying.";
    return `Shopify proxy call failed: ${error instanceof Error ? error.message : String(error)}`;
  },
};

export const SHOPIFY_TOOLS: readonly ConnectionTool[] = [callTool];

export const SHOPIFY_CALL_ACTION = callTool.name;
