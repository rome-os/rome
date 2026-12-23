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
  retiredTriggerError,
} from "../../shared.js";

const log = createAppLogger("connector_event_search");

const inputSchema = z.object({
  toolkit: z
    .string()
    .min(1)
    .describe("Toolkit slug to list triggers for, e.g. 'googlecalendar', 'linear', 'stripe'"),
  regex: z
    .string()
    .optional()
    .describe(
      "Case-insensitive regex to filter triggers by slug/name/description; omit to list all",
    ),
});

export function createAction(config: ActionConfig, deps: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: inputSchema,
    execute: async ({ toolkit, regex }) => {
      if (isRetiredComposioToolkit(toolkit)) {
        return { status: "error", error: retiredTriggerError(toolkit) };
      }
      let filter: RegExp | undefined;
      if (regex != null) {
        try {
          filter = new RegExp(regex, "i");
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { status: "error", error: `Invalid regex "${regex}": ${message}` };
        }
      }

      try {
        let events = await new Composio(deps.appContext).triggerTypes(toolkit);
        if (filter) {
          const f = filter;
          events = events.filter((e) => f.test(e.slug) || f.test(e.name) || f.test(e.description));
        }
        return { status: "ok", data: { events, count: events.length } };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error("event search failed", { toolkit, error: message });
        return {
          status: "error",
          error: composioActionError(err, "Composio trigger search failed"),
        };
      }
    },
  });
}
