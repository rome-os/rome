import {
  createAppLogger,
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";

import { Composio, type ProxiedResponse } from "../../api/composio.js";
import { slackToolCall } from "../../api/slack-app-proxy.js";
import {
  buildProxyEndpoint,
  composioActionError,
  isRomeManagedToolkit,
  validateProxyEndpoint,
} from "../../shared.js";

const log = createAppLogger("connector_proxy");

const GITHUB_TOOLKIT = "github";
const SLACK_TOOLKIT = "slack";
const SHOPIFY_TOOLKIT = "shopify";
const GMAIL_TOOLKIT = "gmail";
const GMAIL_HOSTS: ReadonlySet<string> = new Set(["gmail.googleapis.com", "www.googleapis.com"]);
const OUTLOOK_HOST = "graph.microsoft.com";
const NOTION_TOOLKIT = "notion";

// The headers a Notion call may carry: only the API version, under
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
      "Provider API host. Omit it for single-host toolkits — Rome fills in the toolkit's default host. Omit it for Shopify too — Rome uses the connected store's '<store>.myshopify.com', and with several stores `account` or this says which. Supply it only when the toolkit has no fixed host (Supabase's '<project-ref>.supabase.co', Freshdesk's '<domain>.freshdesk.com') or to target a non-default host (Dropbox content 'content.dropboxapi.com', GitHub uploads 'uploads.github.com').",
    ),
  account: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Which account of the toolkit to use, as `<connections>` shows it. Needed only when the toolkit has more than one. Give it here, among the arguments.",
    )
    .meta({ "x-account-of": "toolkit" }),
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

export function createAction(config: ActionConfig, deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: inputSchema,
    execute: async ({ toolkit, path, host, account, method, body, query, headers }) => {
      const onAccount = account === undefined ? [] : ([{ account }] as const);
      // Core holds the store's token and checks the call. A host names the store as an
      // account does.
      if (toolkit.toLowerCase() === SHOPIFY_TOOLKIT) {
        const store = host
          ?.trim()
          .replace(/^https?:\/\//i, "")
          .replace(/\/+$/, "")
          .toLowerCase();
        if (store && account && store !== account.trim().toLowerCase()) {
          return {
            status: "error",
            error: `Refusing to proxy: host names the store ${store}, but account names ${account}. Give only the one you mean.`,
          };
        }
        return deps.appContext.runAction(
          `${SHOPIFY_TOOLKIT}:call`,
          {
            path,
            method,
            ...(query ? { query } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(headers ? { headers } : {}),
          },
          { account: store ?? account },
        );
      }

      // Assemble the absolute endpoint from the relative `path` + (optional)
      // `host`. For single-host toolkits Rome fills the host from its catalog; a
      // per-connection host (Supabase) must pass `host`. Done before any network
      // call or credential use, so a malformed path/host can't reach the token.
      const built = buildProxyEndpoint(toolkit, path, host);
      if (!built.ok) {
        return { status: "error", error: `Refusing to proxy: ${built.message}` };
      }
      const endpoint = built.endpoint;
      // Validate the assembled endpoint BEFORE any network call or credential use.
      // The proxy forwards the connection's live OAuth credential to `endpoint`, so
      // an off-provider host would exfiltrate the token — reject anything that
      // isn't an https URL on one of the toolkit's own API domains. This is the
      // gate even for a caller-supplied `host`. Fail-closed and ahead of any
      // call to Composio, so a malicious host can never reach the credential.
      const rejection = validateProxyEndpoint(toolkit, endpoint);
      if (rejection) {
        return { status: "error", error: `Refusing to proxy: ${rejection.message}` };
      }

      // Core calls GitHub with its own connection.
      if (toolkit.toLowerCase() === GITHUB_TOOLKIT) {
        const url = new URL(endpoint);
        const result = await deps.appContext.runAction(
          `${GITHUB_TOOLKIT}:call`,
          {
            path: `${url.pathname}${url.search}`,
            method,
            host: url.host,
            ...(query ? { query } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(headers ? { headers } : {}),
          },
          ...onAccount,
        );
        // An answer of GitHub's own, a refusal included, is no failed call.
        if (result.status !== "ok") return result;
        return mapProxyResponse(toolkit, method, endpoint, result.data as ProxiedResponse);
      }

      // Slack goes to the tools of Rome's own Slack app, whose credential stays
      // in core.
      if (toolkit.toLowerCase() === SLACK_TOOLKIT) {
        // A parameter can come in the path's query string as well as in
        // `query`; `query` wins a clash.
        const url = new URL(endpoint);
        const call = slackToolCall({
          method,
          path: url.pathname,
          body,
          query: { ...Object.fromEntries(url.searchParams), ...query },
        });
        if ("refused" in call) return { status: "error", error: call.refused };
        const result = await deps.appContext.runAction(
          `${SLACK_TOOLKIT}:${call.tool}`,
          call.args,
          ...onAccount,
        );
        if (result.status !== "ok") return result;
        const data = { ok: true, ...(result.data as Record<string, unknown>) };
        return { status: "ok", data: { status: 200, data, headers: {} } };
      }

      // Notion runs only on Rome's own connection, held by core, which says how
      // to connect it when it isn't. Core checks the path against its
      // allowlist, so a parameter in the path's query string moves into `query`
      // (which wins a clash).
      if (toolkit.toLowerCase() === NOTION_TOOLKIT) {
        const url = new URL(endpoint);
        const merged = { ...Object.fromEntries(url.searchParams), ...query };
        const notionCallHeaders = notionHeaders(headers);
        return await deps.appContext.runAction(
          `${NOTION_TOOLKIT}:call`,
          {
            path: url.pathname,
            method,
            ...(Object.keys(merged).length > 0 ? { query: merged } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(notionCallHeaders ? { headers: notionCallHeaders } : {}),
          },
          ...onAccount,
        );
      }

      // Gmail runs only on Rome's Google connection, whose credential stays in
      // core: core reads it, and says how to connect Gmail when it isn't.
      if (toolkit.toLowerCase() === GMAIL_TOOLKIT) {
        const { host: called } = new URL(endpoint);
        if (!GMAIL_HOSTS.has(called)) {
          return {
            status: "error",
            error: `Refusing to proxy: Gmail is at ${[...GMAIL_HOSTS].join(" or ")}, not ${called}.`,
          };
        }
        // The tool refuses what is no plain read, in its own words.
        return await deps.appContext.runAction(
          "gmail:read",
          {
            path,
            method,
            ...(query ? { query } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(headers !== undefined ? { headers } : {}),
          },
          ...onAccount,
        );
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
        const { host: called } = new URL(endpoint);
        if (called !== OUTLOOK_HOST) {
          return {
            status: "error",
            error: `Refusing to proxy: Outlook is at ${OUTLOOK_HOST}, not ${called}.`,
          };
        }
        // Core answers every outcome, not connected included, in its own words.
        return deps.appContext.runAction(
          "outlook:read",
          {
            path,
            method,
            ...(query ? { query } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(headers !== undefined ? { headers } : {}),
          },
          ...onAccount,
        );
      }

      if (account !== undefined) {
        return {
          status: "error",
          error: `${toolkit} has one account in Rome, so it takes no \`account\`. Call it again without it.`,
        };
      }

      try {
        // The request goes as the toolkit's one connected account, which core
        // finds: an unconnected toolkit, or one connected twice, fails with what
        // to do.
        const res = await new Composio(deps.appContext).proxy({
          toolkit,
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
          error: composioActionError(err, "Composio proxy call failed", toolkit),
        };
      }
    },
  });
}
