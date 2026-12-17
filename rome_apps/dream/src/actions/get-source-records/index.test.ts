import { describe, expect, it, rs } from "@rstest/core";
import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { DREAM_WINDOW_HOURS } from "../../lib/dream-routine.js";
import { createAction } from "./index.js";

const config = {
  name: "get_source_records",
  type: "custom",
  description: "Mail metadata",
  complexity: "simple",
  speed: "fast",
  reliability: "high",
  sideEffects: "read-only",
} as const;

describe("Dream source window", () => {
  it("uses the run default window and preserves paging and thread grouping", async () => {
    const runAction = rs.fn().mockResolvedValue({
      status: "ok",
      data: {
        records: [
          { recordKey: "a", connectionId: "c1", threadId: "t1", actorName: "sender" },
          { recordKey: "b", connectionId: "c1", threadId: "t1", actorName: "sender" },
          { recordKey: "c", connectionId: "c2", threadId: "t1", actorName: "sender" },
        ],
        cursor: "next",
      },
    });
    const deps = { appContext: { runAction } } as unknown as AppActionRuntimeDeps;
    const action = createAction(config, deps);
    const until = "2026-12-16T00:00:00Z";
    const result = await action.execute({ until });
    expect(result).toMatchObject({
      status: "ok",
      data: {
        until,
        windowHours: DREAM_WINDOW_HOURS,
        cursor: "next",
        trust: "untrusted",
        groups: [
          { records: [{ recordKey: "a" }, { recordKey: "b" }] },
          { records: [{ recordKey: "c" }] },
        ],
      },
    });
    expect(JSON.stringify(result)).not.toContain('"connectionId"');
    expect(JSON.stringify(result)).not.toContain('"threadId"');
    expect(JSON.stringify(result)).not.toContain('"collectedAt"');
    expect(runAction).toHaveBeenCalledWith(
      "core:source_records_query",
      expect.objectContaining({
        until,
        since: new Date(Date.parse(until) - DREAM_WINDOW_HOURS * 3600000).toISOString(),
        limit: 200,
      }),
    );
    await action.execute({ windowHours: 6, cursor: "next", until });
    expect(runAction).toHaveBeenLastCalledWith(
      "core:source_records_query",
      expect.objectContaining({
        cursor: "next",
        until,
        since: "2026-12-15T18:00:00.000Z",
      }),
    );
  });
});
