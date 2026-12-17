import {
  createAppLogger,
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
  type ChannelsService,
} from "@rome-os/app-runtime";

import type { ProxiedResponse } from "../../api/composio-client.js";
import { githubProxyCall, readGithubOAuthToken } from "../../api/github-proxy.js";
import {
  readShopifyOAuthToken,
  shopifyGraphqlError,
  shopifyGraphqlOnlyRejection,
  shopifyProxyCall,
  type ShopifyOAuthToken,
} from "../../api/shopify-proxy.js";
import {
  SLACK_APP_CONNECT_HINT,
  SLACK_APP_NOT_READY,
  slackAppConnection,
  slackAppProxyCall,
} from "../../api/slack-app-proxy.js";
import {
  buildProxyEndpoint,
  composioActionError,
  isRomeManagedToolkit,
  loadConnectorClient,
  romeManagedConnectHint,
  ROME_USER_ID,
  validateProxyEndpoint,
} from "../../shared.js";

const log = createAppLogger("connector_proxy");

const GITHUB_TOOLKIT = "github";
const SLACK_TOOLKIT = "slack";
const SHOPIFY_TOOLKIT = "shopify";
const GMAIL_TOOLKIT = "gmail";
const NOTION_TOOLKIT = "notion";

// The headers a Rome-managed Notion call may carry: only the API version, under
// the name core expects whatever its case. Content-Type is dropped, since core
// always sends JSON; core refuses any other header.
function notionHeaders(headers: Record<string, string> | undefined) {
  if (!headers) return undefined;
  const kept = Object.entries(headers)
    .filter(([name]) => name.toLowerCase() !== "content-type")
    .map(([name, value]) => [
      name.toLowerCase() === "notion-version" ? "Notion-Version" : name,
      value,
    ]);
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}
// Whether an Outlook call touches mail, the only part of Microsoft Graph Rome's
// Outlook connection answers. It reads the built endpoint's decoded path, so spacing, a
// query string, an encoded segment or another user's mailbox can't route mail
// around core; core's strict allowlist then refuses what it doesn't support.
// Anything undecodable counts as mail, so it fails closed.
function isOutlookMailCall(endpoint: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(new URL(endpoint).pathname);
  } catch {
    return true;
  }
  return (
    /^\/[^/]+\/me\/?$/i.test(path) ||
    // A batch can carry mail sub-requests; core refuses it.
    /\/\$batch\/?$/i.test(path) ||
    /\/(?:messages|mailfolders|(?:microsoft\.graph\.)?sendmail)(?:[/(]|$)/i.test(path)
  );
}

/**
 * Map a verbatim upstream response to an ActionResult, fail-closed. The proxy
 * (Composio or Rome's own GitHub path) returns the provider's HTTP status, so a
 * non-2xx is the provider refusing the request (auth, validation, not-found).
 * Surfacing that as `status: "ok"` would let callers (and generated workflow code)
 * read `.data` and march on as if it worked, since the runAction contract treats
 * `status !== "ok"` as the only failure signal. Only a genuine 2xx returns `ok`,
 * carrying the provider's status, body, and headers as `data`.
 */
function mapProxyResponse(toolkit: string, method: string, endpoint: string, res: ProxiedResponse) {
  if (res.status < 200 || res.status >= 300) {
    return {
      status: "error" as const,
      error: `${toolkit} API returned ${res.status} for ${method} ${endpoint}: ${JSON.stringify(res.data)}`,
    };
  }
  return {
    status: "ok" as const,
    data: { status: res.status, data: res.data, headers: res.headers },
  };
}

const inputSchema = z.object({
  toolkit: z
    .string()
    .min(1)
    .describe(
      "Owning toolkit slug whose connected account authenticates the call, e.g. 'gmail', 'slack', 'linear'",
    ),
  path: z
    .string()
    .min(1)
    .describe(
      "Relative path of the provider's native API endpoint, beginning with '/', e.g. '/gmail/v1/users/me/messages', '/graphql', '/api/chat.postMessage'. Do NOT include the scheme or host — Rome prepends the toolkit's host (see `host`).",
    ),
  host: z
    .string()
    .optional()
    .describe(
      "Provider API host. Omit it for single-host toolkits — Rome fills in the toolkit's default host. Omit it for Shopify too — Rome uses the connected store's '<store>.myshopify.com'. Supply it only when the toolkit has no fixed host (Supabase's '<project-ref>.supabase.co', Freshdesk's '<domain>.freshdesk.com') or to target a non-default host (Dropbox content 'content.dropboxapi.com', GitHub uploads 'uploads.github.com').",
    ),
  method: z
    .enum(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD"])
    .describe("HTTP method for the request"),
  body: z
    .unknown()
    .optional()
    .describe(
      "JSON request body for POST/PUT/PATCH (a GraphQL { query } object, a REST payload, …)",
    ),
  query: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .optional()
    .describe(
      "Query-string parameters as { name: value }, e.g. { profile: handle, limit: 10, singleEvents: true }. Booleans are sent as 'true'/'false'. Pass dynamic or step-sourced values HERE — never string-build them into the path (query-param injection).",
    ),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe("Extra request headers as { name: value }, e.g. { 'Notion-Version': '2022-06-28' }."),
});

export function createAction(
  config: ActionConfig,
  deps: AppActionRuntimeDeps<{ channelsService?: ChannelsService }>,
): Action {
  return defineAction({
    config,
    schema: inputSchema,
    execute: async ({ toolkit, path, host, method, body, query, headers }) => {
      // Shopify's API host is the connected store's own domain, which only the
      // token file knows, so read it before assembling the endpoint. The store
      // domain isn't secret; the token is not used until the endpoint clears
      // the checks below.
      let shopifyToken: ShopifyOAuthToken | null = null;
      if (toolkit.toLowerCase() === SHOPIFY_TOOLKIT) {
        shopifyToken = await readShopifyOAuthToken();
        if (!shopifyToken) {
          return { status: "error", error: romeManagedConnectHint(toolkit) };
        }
      }

      // Assemble the absolute endpoint from the relative `path` + (optional)
      // `host`. For single-host toolkits Rome fills the host from its catalog; a
      // per-connection host (Supabase) must pass `host`, and Shopify's defaults to
      // the connected store. Done before any network call or credential use, so a
      // malformed path/host can't reach the token.
      const built = buildProxyEndpoint(toolkit, path, host ?? shopifyToken?.shop);
      if (!built.ok) {
        return { status: "error", error: `Refusing to proxy: ${built.message}` };
      }
      const endpoint = built.endpoint;
      // Validate the assembled endpoint BEFORE any network call or credential use.
      // The proxy forwards the connection's live OAuth credential to `endpoint`, so
      // an off-provider host would exfiltrate the token — reject anything that
      // isn't an https URL on one of the toolkit's own API domains. This is the
      // gate even for a caller-supplied `host`. Fail-closed and ahead of the
      // sign-in check, so a malicious host can never reach the credential
      // regardless of session state.
      const rejection = validateProxyEndpoint(toolkit, endpoint);
      if (rejection) {
        return { status: "error", error: `Refusing to proxy: ${rejection.message}` };
      }

      // GitHub is brokered by Rome's own integration (Rome Cloud OAuth), not
      // Composio, so it proxies directly with the guardian's OAuth token instead
      // of going through a Composio managed connection. The endpoint has already
      // cleared the host allowlist above, so the token is only ever sent to a
      // github.com host.
      if (toolkit.toLowerCase() === GITHUB_TOOLKIT) {
        const token = await readGithubOAuthToken();
        if (!token) {
          return { status: "error", error: romeManagedConnectHint(toolkit) };
        }
        try {
          const res = await githubProxyCall({ token, endpoint, method, body, query, headers });
          return mapProxyResponse(toolkit, method, endpoint, res);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log.error("github proxy call failed", { endpoint, method, error: message });
          return { status: "error", error: `GitHub proxy call failed: ${message}` };
        }
      }

      // Slack goes through Rome's own Slack app connection, which keeps its
      // token to itself, so this app hands it the call. The endpoint has
      // already cleared the host allowlist above.
      if (toolkit.toLowerCase() === SLACK_TOOLKIT) {
        const channels = deps.channelsService;
        const app = channels ? await slackAppConnection(channels) : null;
        if (!channels || !app) return { status: "error", error: SLACK_APP_CONNECT_HINT };
        if (!app.account) return { status: "error", error: SLACK_APP_NOT_READY };
        // A parameter can come in the path's query string as well as in
        // `query`; `query` wins a clash.
        const url = new URL(endpoint);
        return slackAppProxyCall({
          channels,
          account: app.account,
          method,
          path: url.pathname,
          body,
          query: { ...Object.fromEntries(url.searchParams), ...query },
        });
      }

      // Shopify is brokered by Rome's own integration (Rome Cloud OAuth), not
      // Composio. A store's token opens only that store, so beyond the
      // myshopify.com allowlist the endpoint must be the connected store itself,
      // and only its GraphQL Admin API endpoint.
      if (shopifyToken) {
        const endpointHost = new URL(endpoint).hostname.toLowerCase();
        if (endpointHost !== shopifyToken.shop) {
          return {
            status: "error",
            error: `Refusing to proxy: the connected Shopify store is ${shopifyToken.shop}, not ${endpointHost}. Omit "host" to call the connected store.`,
          };
        }
        const notGraphql = shopifyGraphqlOnlyRejection(endpoint, method);
        if (notGraphql) {
          return { status: "error", error: `Refusing to proxy: ${notGraphql}.` };
        }
        try {
          const res = await shopifyProxyCall({
            token: shopifyToken,
            endpoint,
            method,
            body,
            query,
            headers,
          });
          // Shopify answers a failed GraphQL query with HTTP 200 and an `errors`
          // array; fail closed on it so a refusal can't be read as success.
          if (res.status >= 200 && res.status < 300) {
            const graphqlError = shopifyGraphqlError(res.data);
            if (graphqlError) {
              return {
                status: "error",
                error: `shopify API returned errors for ${method} ${endpoint}: ${graphqlError}`,
              };
            }
          }
          return mapProxyResponse(toolkit, method, endpoint, res);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log.error("shopify proxy call failed", { endpoint, method, error: message });
          return { status: "error", error: `Shopify proxy call failed: ${message}` };
        }
      }

      // Notion prefers the Rome-managed connection held by core. Only its absence
      // falls back to Composio; a broken grant never switches workspaces. Core
      // checks the path against its allowlist, so a parameter in the path's
      // query string moves into `query` (which wins a clash).
      if (toolkit.toLowerCase() === NOTION_TOOLKIT) {
        const url = new URL(endpoint);
        const merged = { ...Object.fromEntries(url.searchParams), ...query };
        const notionCallHeaders = notionHeaders(headers);
        const managed = await deps.appContext.runAction("core:notion_call", {
          path: url.pathname,
          method,
          host: url.host,
          ...(Object.keys(merged).length > 0 ? { query: merged } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(notionCallHeaders ? { headers: notionCallHeaders } : {}),
        });
        if (managed.status !== "error" || !managed.error.startsWith("notion_not_connected:")) {
          return managed;
        }
      }

      // Gmail runs only on Rome's Google connection, whose credential stays in
      // core: core reads it, and says how to connect Gmail when it isn't.
      if (toolkit.toLowerCase() === GMAIL_TOOLKIT) {
        return await deps.appContext.runAction("core:gmail_read", {
          path,
          method,
          host: new URL(endpoint).host,
          ...(query ? { query } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(headers !== undefined ? { headers } : {}),
        });
      }

      // Outlook runs only on Rome's own Outlook connection, which reads mail.
      // Calendar, contacts and the rest of Graph have no connection to use.
      if (toolkit.toLowerCase() === "outlook") {
        if (!isOutlookMailCall(endpoint)) {
          return {
            status: "error",
            error: `Rome's Outlook connection reads and sends mail only. ${method} ${endpoint} is outside it: calendar, contacts and the rest of Microsoft Graph are not available.`,
          };
        }
        // Core answers every outcome, not connected included, in its own words.
        return deps.appContext.runAction("core:outlook_read", {
          path,
          method,
          host: new URL(endpoint).host,
          ...(query ? { query } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(headers !== undefined ? { headers } : {}),
        });
      }

      const client = await loadConnectorClient(deps.appContext);
      if (!client) {
        return {
          status: "error",
          error: `Not signed in to Composio. Call connector:connector_login once to sign in, then re-run connector:connector_proxy for "${endpoint}".`,
        };
      }
      try {
        // The proxy authenticates as the guardian's managed connected account, so
        // an unconnected toolkit can't call its API. Resolve it explicitly and
        // surface a clear "connect first" error rather than letting Composio
        // reject with an opaque message — and fail loud on the duplicate-connection
        // invariant violation, mirroring connector_tool_execute.
        const account = await client.findActiveConnectedAccount(ROME_USER_ID, toolkit);
        if (account.kind === "none") {
          return {
            status: "error",
            error: isRomeManagedToolkit(toolkit)
              ? romeManagedConnectHint(toolkit)
              : `Toolkit "${toolkit}" is not connected. Call connector:connector_connect with toolkit "${toolkit}" first, then re-run connector:connector_proxy.`,
          };
        }
        if (account.kind === "ambiguous") {
          return {
            status: "error",
            error: `Toolkit "${toolkit}" has ${account.ids.length} active managed connections — resolve the duplicate in Settings › Connections before proxying calls.`,
          };
        }
        const res = await client.proxyTool({
          connectedAccountId: account.id,
          endpoint,
          method,
          body,
          query,
          headers,
        });
        return mapProxyResponse(toolkit, method, endpoint, res);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error("proxy call failed", { toolkit, endpoint, method, error: message });
        return {
          status: "error",
          error: await composioActionError(
            client,
            err,
            "Composio proxy call failed",
            `connector_proxy for "${endpoint}"`,
          ),
        };
      }
    },
  });
}
