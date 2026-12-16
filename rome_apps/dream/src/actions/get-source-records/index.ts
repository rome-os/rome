import {
  defineAction,
  z,
  type Action,
  type ActionConfig,
  type AppActionRuntimeDeps,
} from "@rome-os/app-runtime";

import { DREAM_WINDOW_HOURS } from "../../lib/dream-routine.js";

export function createAction(config: ActionConfig, { appContext }: AppActionRuntimeDeps): Action {
  return defineAction({
    config,
    schema: z.object({
      windowHours: z
        .number()
        .positive()
        .max(24 * 365)
        .default(DREAM_WINDOW_HOURS),
      cursor: z.string().optional(),
      until: z.iso.datetime().optional(),
    }),
    execute: async ({ windowHours, cursor, until }) => {
      const end = until ?? new Date().toISOString();
      const since = new Date(Date.parse(end) - windowHours * 3_600_000).toISOString();
      const result = await appContext.runAction("core:source_records_query", {
        since,
        until: end,
        cursor,
        limit: 200,
      });
      if (result.status !== "ok") return result;
      const page = result.data as {
        records: { actorName: string; threadId: string | null; connectionId: string }[];
        cursor: string | null;
      };
      const groups = new Map<string, typeof page.records>();
      for (const record of page.records) {
        const key = JSON.stringify([record.connectionId, record.threadId ?? record.actorName]);
        groups.set(key, [...(groups.get(key) ?? []), record]);
      }
      return {
        status: "ok",
        data: {
          groups: [...groups].map(([key, records]) => ({ key, records })),
          cursor: page.cursor,
          until: end,
          windowHours,
          trust: "untrusted",
        },
      };
    },
  });
}
