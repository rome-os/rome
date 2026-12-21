import {
  createAppLogger,
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";

import { composioActionError, subscribeTriggerFeed } from "../../shared.js";

const log = createAppLogger("connector_event_subscribe");

const inputSchema = z.object({
  toolkit: z
    .string()
    .min(1)
    .describe("Owning toolkit slug of the trigger, e.g. 'googlecalendar', 'notion', 'linear'"),
  slug: z
    .string()
    .min(1)
    .describe(
      "Trigger slug to subscribe to, e.g. 'GOOGLECALENDAR_EVENT_STARTING_SOON_TRIGGER' (from connector:connector_event_search)",
    ),
  config: z
    .record(z.string(), z.unknown())
    .describe(
      "Trigger configuration matching the `config` schema from connector:connector_event_schema; pass {} when none is required",
    ),
});

export function createAction(config: ActionConfig, deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: inputSchema,
    execute: async ({ toolkit, slug, config: triggerConfig }) => {
      // GitHub events don't run through Composio — Rome registers its own webhook.
      // Redirect to the dedicated action rather than attempting a Composio trigger
      // that has no connected account to arm.
      if (toolkit.toLowerCase() === "github") {
        return {
          status: "error",
          error:
            "GitHub events don't run through Composio. Use connector:connector_github_subscribe with a repo ('owner/name') or org and the events you want — it registers Rome's own GitHub webhook.",
        };
      }
      try {
        const result = await subscribeTriggerFeed(deps.appContext, {
          slug,
          config: triggerConfig,
          expectedToolkit: toolkit,
        });
        if (!result.ok) {
          return { status: "error", error: result.message };
        }
        return {
          status: "ok",
          data: { eventName: result.eventName, triggerInstanceId: result.triggerInstanceId },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error("event subscribe failed", { slug, toolkit, error: message });
        return {
          status: "error",
          error: composioActionError(err, "Composio trigger subscribe failed", toolkit),
        };
      }
    },
  });
}
