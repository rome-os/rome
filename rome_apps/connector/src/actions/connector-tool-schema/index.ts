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
  isRetiredComposioToolkit,
  romeManagedToolExecuteHint,
} from "../../shared.js";

const log = createAppLogger("connector_tool_schema");

const inputSchema = z.object({
  toolkit: z
    .string()
    .min(1)
    .describe("Owning toolkit slug of the tool, e.g. 'googlecalendar', 'linear', 'stripe'"),
  slug: z
    .string()
    .min(1)
    .describe(
      "Tool slug to fetch the schema for, e.g. 'GOOGLECALENDAR_CREATE_EVENT' (from connector:connector_search)",
    ),
});

export function createAction(config: ActionConfig, deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: inputSchema,
    execute: async ({ toolkit, slug }) => {
      if (isRetiredComposioToolkit(toolkit)) {
        return { status: "error", error: romeManagedToolExecuteHint(toolkit) };
      }
      try {
        const schema = await new Composio(deps.appContext).toolSchema(slug);
        // The slug already encodes a toolkit, but deriving the owner by splitting
        // the slug prefix breaks on multi-word toolkits (MICROSOFT_TEAMS). The
        // retrieve response carries the authoritative owner, so cross-check the
        // declared toolkit against it and reject a mismatch loudly rather than
        // hand back a schema for a different toolkit than the caller asked for.
        if (schema.toolkitSlug.toLowerCase() !== toolkit.toLowerCase()) {
          return {
            status: "error",
            error: `Tool "${slug}" belongs to toolkit "${schema.toolkitSlug}", not "${toolkit}". Re-run with the correct toolkit.`,
          };
        }
        return {
          status: "ok",
          data: {
            slug: schema.slug,
            name: schema.name,
            description: schema.description,
            input: schema.input,
            output: schema.output,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error("tool schema fetch failed", { slug, toolkit, error: message });
        return {
          status: "error",
          error: composioActionError(err, "Composio tool schema fetch failed"),
        };
      }
    },
  });
}
