import {
  createAppLogger,
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";

import { Composio } from "../../api/composio.js";
import {
  composioActionError,
  isRomeManagedToolkit,
  isSupportedToolkit,
  romeManagedConnectHint,
  unsupportedToolkitHint,
} from "../../shared.js";
import { connectWidget } from "../../connect-widget.js";

const log = createAppLogger("connector_connect");

const inputSchema = z.object({
  toolkit: z
    .string()
    .min(1)
    .describe(
      "Toolkit slug to connect, e.g. 'notion', 'linear', 'googlecalendar', 'supabase', 'neon'",
    ),
});

export function createAction(config: ActionConfig, deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: inputSchema,
    execute: async ({ toolkit }) => {
      // Rome-brokered toolkits (GitHub, Slack, Shopify) are connected by Rome
      // itself, through core's own connect_service tool and card. Never start a
      // Composio OAuth here: that would create a second, unmanaged connection.
      if (isRomeManagedToolkit(toolkit)) {
        return { status: "error", error: romeManagedConnectHint(toolkit) };
      }
      // Rome can only broker toolkits in its supported catalog — those are the
      // ones with a Composio managed auth config. connector_search exposes
      // Composio's full catalog, so reject an out-of-catalog slug here rather
      // than render an inline connect card that has no name/scope and would fail
      // at the gateway.
      if (!isSupportedToolkit(toolkit)) {
        return { status: "error", error: unsupportedToolkitHint(toolkit) };
      }
      try {
        const listed = await new Composio(deps.appContext).accounts();
        if (!listed.ready)
          return { status: "error", error: `Composio is unavailable: ${listed.reason}` };
        const active = listed.accounts.filter(
          (account) =>
            account.toolkit === toolkit.toLowerCase() && account.status.toUpperCase() === "ACTIVE",
        );
        if (active.length === 1) return { status: "ok", data: { toolkit, status: "connected" } };
        if (active.length > 1) {
          return {
            status: "error",
            error: `Toolkit "${toolkit}" has ${active.length} connected accounts. Ask the guardian to keep one in Settings → Connections.`,
          };
        }
        // Not connected: show the connect card. Its presses go to this app's
        // API through core, which starts the OAuth and checks the connection;
        // the app's reply answers the agent once the toolkit is connected.
        return { status: "show_widget", widget: connectWidget(toolkit) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error("connector add failed", { toolkit, error: message });
        return {
          status: "error",
          error: composioActionError(err, `Could not prepare "${toolkit}" for connection`),
        };
      }
    },
  });
}
