import { createAppLogger, defineAction, z } from "@rome-os/app-runtime";
import type { Action, ActionConfig, CatalogEvent } from "@rome-os/app-runtime";

const log = createAppLogger("search-event-catalog");

export interface SearchEventCatalogDeps {
  eventCatalog: { search(query: string, limit?: number): Promise<CatalogEvent[]> };
}

// Saved prompts may still send `match` and `account`, which are dropped.
const inputSchema = z.object({
  query: z
    .string()
    .describe("A regular expression, such as pull.?request|merge. Empty lists events by name.")
    .default(""),
  limit: z.number().optional().describe("Optional. 10 when omitted, at most 25."),
});

export function createAction(config: ActionConfig, deps: SearchEventCatalogDeps): Action {
  return defineAction({
    config,
    schema: inputSchema,
    execute: async ({ query, limit }) => {
      const events = await deps.eventCatalog.search(query, limit);
      log.info("searched event catalog", { query, returned: events.length });
      return { status: "ok", data: { events } };
    },
  });
}
