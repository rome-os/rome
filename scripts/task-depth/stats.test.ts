import { describe, expect, it } from "@rstest/core";
import {
  DEFAULT_STATS_OPTIONS,
  type DepthEvent,
  type TaskInfo,
  type TurnRow,
  depthEventOf,
  depthEventsSql,
  depthStats,
  nameSimilarity,
  statsMarkdown,
  taskTurnsSql,
  turnsByTask,
} from "./stats.js";

const HOUR = 3_600_000;

const event = (over: Partial<DepthEvent>): DepthEvent => ({
  at: 0,
  concierge: "c1",
  task: "t1",
  via: "chat_start",
  depth: "standard",
  effort: "medium",
  ...over,
});

const turn = (over: Partial<TurnRow>): TurnRow => ({
  trace: "tr1",
  name: "model.turn",
  thread: "webchat:t1",
  model: "claude-opus-5-5",
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  calls: 1,
  costUsd: 0.5,
  turn: "u1",
  accounted: true,
  at: 1_000,
  ms: 10_000,
  ...over,
});

describe("depthEventOf", () => {
  it("reads a start and leaves out a task started with no depth", () => {
    expect(
      depthEventOf({
        at: "5",
        concierge: "c",
        task: "t",
        via: "chat_start",
        depth: "deep",
        effort: "high",
      }),
    ).toEqual({
      at: 5,
      concierge: "c",
      task: "t",
      via: "chat_start",
      depth: "deep",
      effort: "high",
    });
    expect(depthEventOf({ at: "5", task: "t", via: "chat_start", depth: "null" })).toBeNull();
    expect(depthEventOf({ at: "5", task: "t", via: "chat_start", depth: "" })).toBeNull();
  });

  it("reads an effort the line left out as none", () => {
    expect(
      depthEventOf({ at: "5", task: "t", via: "chat_send", depth: "deep", effort: "null" })?.effort,
    ).toBeNull();
  });
});

describe("turnsByTask", () => {
  it("counts a subagent's turn for its task, by thread key or by trace, and never the Concierge's", () => {
    const rows = [
      turn({ thread: "webchat:t1", trace: "a" }),
      turn({ thread: "webchat:t1:subagent:s1", trace: "a" }),
      turn({ thread: "", trace: "a" }),
      turn({ thread: "webchat:c1", trace: "a" }),
      turn({ thread: "", trace: "b" }),
    ];
    const byTask = turnsByTask(rows, new Set(["t1"]));
    expect(byTask.get("t1")).toHaveLength(3);
    expect([...byTask.keys()]).toEqual(["t1"]);
  });
});

describe("depthStats", () => {
  it("counts a move up for the depth the task started at, and prices each turn at the depth it ran", () => {
    const stats = depthStats(
      [
        event({ task: "t1", at: 0 }),
        event({ task: "t1", at: 5 * HOUR, via: "chat_send", depth: "deep", effort: "high" }),
        event({ task: "t2", at: 0 }),
      ],
      [
        turn({ thread: "webchat:t1", at: 1_000, costUsd: 1 }),
        turn({ thread: "webchat:t1", trace: "tr2", at: 6 * HOUR, costUsd: 3 }),
        turn({ thread: "webchat:t2", trace: "tr3", at: 2_000, costUsd: 0.5 }),
      ],
      null,
    );
    const standard = stats.byStart.find((row) => row.depth === "standard")!;
    expect(standard.tasks).toBe(2);
    expect(standard.movedUp).toBe(1);
    expect(standard.usd?.mean).toBeCloseTo(2.25);
    expect(standard.redone).toBeNull();
    expect(stats.byTurn).toEqual([
      { depth: "standard", effort: "medium", turns: 2, usd: 1.5 },
      { depth: "deep", effort: "high", turns: 1, usd: 3 },
    ]);
  });

  it("counts the first turn at the start depth when the start's line came just after it", () => {
    const stats = depthStats([event({ at: 2_000 })], [turn({ at: 1_000 })], null);
    expect(stats.byTurn[0]?.depth).toBe("standard");
  });

  it("leaves out a task whose start is not in the window", () => {
    const stats = depthStats([event({ via: "chat_send", depth: "deep" })], [turn({})], null);
    expect(stats.tasks).toHaveLength(0);
  });

  it("counts a deep task that ended within the fast calls", () => {
    const stats = depthStats(
      [event({ task: "t1", depth: "deep" }), event({ task: "t2", depth: "deep" })],
      [
        turn({ thread: "webchat:t1", calls: 3 }),
        turn({ thread: "webchat:t2", trace: "x", calls: 40 }),
      ],
      null,
    );
    expect(stats.byStart.find((row) => row.depth === "deep")?.endedFast).toBe(1);
    expect(stats.byStart.find((row) => row.depth === "quick")?.endedFast).toBeNull();
  });

  it("leaves a task's cost out of the mean when a turn ran on a model without rates", () => {
    const stats = depthStats(
      [event({ task: "t1" }), event({ task: "t2" })],
      [
        turn({ thread: "webchat:t1", model: "no-such-model", costUsd: 0 }),
        turn({ thread: "webchat:t2", trace: "x", costUsd: 2 }),
      ],
      null,
    );
    const standard = stats.byStart.find((row) => row.depth === "standard")!;
    expect(standard.usd).toMatchObject({ mean: 2, priced: 1 });
  });

  it("counts a task as redone by a later one from the same chat on a like name, not by a split of the same request", () => {
    const info = new Map<string, TaskInfo>([
      ["t1", { title: "调研：任务分档的业界做法", sourceMessageId: 1 }],
      ["t2", { title: "任务分档的业界做法（第二轮调研）", sourceMessageId: 2 }],
      ["t3", { title: "写周报", sourceMessageId: 3 }],
      ["t4", { title: "调研：任务分档的业界做法 第二部分", sourceMessageId: 3 }],
      ["t5", { title: "写周报 改", sourceMessageId: 3 }],
    ]);
    const stats = depthStats(
      [
        event({ task: "t1", at: 0 }),
        event({ task: "t2", at: HOUR }),
        event({ task: "t3", at: 2 * HOUR, depth: "quick" }),
        event({ task: "t4", at: 3 * HOUR, concierge: "other" }),
        event({ task: "t5", at: 4 * HOUR, depth: "quick" }),
      ],
      [],
      info,
    );
    expect(stats.redone?.map((pair) => [pair.earlier, pair.later])).toEqual([["t1", "t2"]]);
    expect(stats.byStart.find((row) => row.depth === "standard")?.redone).toBe(1);
    expect(stats.byStart.find((row) => row.depth === "quick")?.redone).toBe(0);
  });

  it("counts no redo past the window", () => {
    const info = new Map<string, TaskInfo>([
      ["t1", { title: "fix the login bug", sourceMessageId: 1 }],
      ["t2", { title: "fix the login bug", sourceMessageId: 2 }],
    ]);
    const stats = depthStats(
      [event({ task: "t1", at: 0 }), event({ task: "t2", at: 8 * 24 * HOUR })],
      [],
      info,
    );
    expect(stats.redone).toEqual([]);
  });
});

describe("nameSimilarity", () => {
  it("ignores case, spaces and punctuation", () => {
    expect(nameSimilarity("Fix the Login bug!", "fix the login bug")).toBe(1);
    expect(nameSimilarity("a", "b")).toBe(0);
    expect(nameSimilarity("weekly report", "deploy the app")).toBeLessThan(0.3);
  });
});

describe("statsMarkdown", () => {
  it("prints the names of redone tasks only when asked", () => {
    const info = new Map<string, TaskInfo>([
      ["t1", { title: "fix the login bug", sourceMessageId: 1 }],
      ["t2", { title: "fix the login bug again", sourceMessageId: 2 }],
    ]);
    const stats = depthStats(
      [event({ task: "t1", at: 0 }), event({ task: "t2", at: HOUR })],
      [turn({})],
      info,
    );
    const meta = { since: "2026-12-07", instances: 1 };
    expect(statsMarkdown(stats, meta)).not.toContain("login");
    expect(statsMarkdown(stats, meta, DEFAULT_STATS_OPTIONS, true)).toContain(
      '"fix the login bug"',
    );
    expect(statsMarkdown(stats, meta)).toContain(
      "| standard | 2 | $0.25 / $0.00 / $0.50 | 0 (0%) | 1 (50%) | – |",
    );
  });
});

describe("SQL", () => {
  it("scopes both queries to one instance when asked, and quotes it", () => {
    expect(depthEventsSql("2026-12-07T00:00:00.000Z", "a'b")).toContain(
      "ResourceAttributes['service.instance.id'] = 'a\\'b'",
    );
    expect(taskTurnsSql("2026-12-07T00:00:00.000Z")).not.toContain("service.instance.id");
    expect(taskTurnsSql("2026-12-07T00:00:00.000Z")).toContain(
      "toDateTime64('2026-12-07 00:00:00.000', 3)",
    );
  });
});
