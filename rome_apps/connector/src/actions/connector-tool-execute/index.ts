import {
  createAppLogger,
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";

import {
  composioActionError,
  githubViaRomeHint,
  isRomeManagedToolkit,
  loadConnectorClient,
  romeManagedConnectHint,
  romeManagedToolExecuteHint,
  ROME_USER_ID,
} from "../../shared.js";

const log = createAppLogger("connector_tool_execute");

const inputSchema = z.object({
  toolkit: z
    .string()
    .min(1)
    .describe("Owning toolkit slug of the tool, e.g. 'googlecalendar', 'notion', 'linear'"),
  slug: z
    .string()
    .min(1)
    .describe(
      "Tool slug to execute, e.g. 'GOOGLECALENDAR_CREATE_EVENT' (from connector:connector_search)",
    ),
  args: z
    .record(z.string(), z.unknown())
    .describe(
      "Arguments matching the tool's input schema (connector:connector_tool_schema). Pass {} if the tool takes none.",
    ),
});

export function createAction(config: ActionConfig, deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: inputSchema,
    execute: async ({ toolkit, slug, args }) => {
      // Rome-managed toolkits have no Composio connection — they run through
      // Rome's own integration and are driven by connector_proxy. Redirect before
      // touching Composio so the agent never waits on a sign-in that can't
      // authorize their tools. GitHub also offers gh/git in the shell.
      if (isRomeManagedToolkit(toolkit)) {
        return {
          status: "error",
          error:
            toolkit.toLowerCase() === "github"
              ? githubViaRomeHint()
              : romeManagedToolExecuteHint(toolkit),
        };
      }
      // While Rome's own Notion connection exists, broken included, Notion's
      // changes go through core, where trash and comments need the guardian's
      // approval. Composio's Notion tools run only while it does not, the same
      // "only absence falls back" rule connector_proxy keeps.
      // The slug names the toolkit too, so a Notion tool under another toolkit's
      // name is held to the same rule.
      if (toolkit.toLowerCase() === "notion" || slug.toUpperCase().startsWith("NOTION_")) {
        const managed = await deps.appContext.runAction("core:notion_call", {
          path: "/v1/users/me",
          method: "GET",
        });
        if (managed.status !== "error" || !managed.error.startsWith("notion_not_connected:")) {
          // A broken or ambiguous connection says what the guardian must do.
          const state = managed.status === "error" ? ` Its state: ${managed.error}` : "";
          return {
            status: "error",
            error: `Notion runs on Rome's own Notion connection here, not Composio's tools. Read and edit with connector:connector_proxy (toolkit notion) or core:notion_call; trash, erase and comment with core:notion_write, which needs the guardian's approval.${state}`,
          };
        }
      }
      const client = await loadConnectorClient(deps.appContext);
      if (!client) {
        return {
          status: "error",
          error: `Not signed in to Composio. Call connector:connector_login once to sign in, then re-run connector:connector_tool_execute for "${slug}".`,
        };
      }
      try {
        // A tool authenticates as the guardian's managed connected account, so an
        // unconnected toolkit can't run. Resolve it explicitly and surface a clear
        // "connect first" error rather than letting Composio reject the call with
        // an opaque message — and fail loud on the duplicate-connection invariant
        // violation, mirroring connector_connect.
        const account = await client.findActiveConnectedAccount(ROME_USER_ID, toolkit);
        if (account.kind === "none") {
          return {
            status: "error",
            error: isRomeManagedToolkit(toolkit)
              ? romeManagedConnectHint(toolkit)
              : `Toolkit "${toolkit}" is not connected. Call connector:connector_connect with toolkit "${toolkit}" first, then re-run connector:connector_tool_execute.`,
          };
        }
        if (account.kind === "ambiguous") {
          return {
            status: "error",
            error: `Toolkit "${toolkit}" has ${account.ids.length} active managed connections — resolve the duplicate in Settings › Connections before executing tools.`,
          };
        }
        const result = await client.executeTool({
          userId: ROME_USER_ID,
          connectedAccountId: account.id,
          slug,
          args,
        });
        // Fail closed on a tool-level refusal. Composio reports a rejected
        // upstream operation as `successful: false` inside an otherwise-200
        // response; surfacing that as `status: "ok"` would let callers (and the
        // workflow template) unwrap `.data` and march on as if it worked, since
        // the default runAction contract treats `status !== "ok"` as the only
        // failure signal. Map the refusal to an action-level error so the
        // contract fails closed; only a genuinely successful call returns `ok`,
        // with the tool's raw payload as `data`.
        if (!result.ok) {
          return {
            status: "error",
            error: `Tool "${slug}" failed: ${result.error ?? "the tool reported failure without an error message."}`,
          };
        }
        return { status: "ok", data: result.data };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error("tool execution failed", { slug, toolkit, error: message });
        return {
          status: "error",
          error: await composioActionError(
            client,
            err,
            "Composio tool execution failed",
            `connector_tool_execute for "${slug}"`,
          ),
        };
      }
    },
  });
}
