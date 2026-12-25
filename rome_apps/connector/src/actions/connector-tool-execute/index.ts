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
  githubViaRomeHint,
  isRetiredComposioToolkit,
  isRomeManagedToolkit,
  romeManagedToolExecuteHint,
} from "../../shared.js";

const log = createAppLogger("connector_tool_execute");

const inputSchema = z.object({
  toolkit: z
    .string()
    .min(1)
    .describe("Owning toolkit slug of the tool, e.g. 'googlecalendar', 'linear', 'stripe'"),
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
      // Rome's own integration and are driven by their own actions. Redirect before
      // touching Composio, which can't authorize their tools. GitHub also offers gh/git in the shell.
      if (isRomeManagedToolkit(toolkit)) {
        return {
          status: "error",
          error:
            toolkit.toLowerCase() === "github"
              ? githubViaRomeHint()
              : romeManagedToolExecuteHint(toolkit),
        };
      }
      // A tool slug starts with its toolkit's: a retired one named under another toolkit.
      const slugToolkit = slug.split("_")[0]!.toLowerCase();
      if (isRetiredComposioToolkit(slugToolkit)) {
        return { status: "error", error: romeManagedToolExecuteHint(slugToolkit) };
      }
      try {
        // A tool runs as the toolkit's one connected account, which core finds:
        // an unconnected toolkit, or one connected twice, fails with what to do.
        const result = await new Composio(deps.appContext).execute(toolkit, slug, args);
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
          error: composioActionError(err, "Composio tool execution failed", toolkit),
        };
      }
    },
  });
}
