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

  it("counts a schedule a connection suggested from its start line", () => {
    const stats = depthStats(
      [event({ task: "t1", via: "suggestion", depth: "quick", effort: "medium" })],
      [turn({ thread: "webchat:t1" })],
      null,
    );
    expect(stats.byStart.find((row) => row.depth === "quick")?.tasks).toBe(1);
  });

  it("reads a move by chat_update as a move", () => {
    expect(
      depthEventOf({ at: "5", task: "t", via: "chat_update", depth: "quick", effort: "medium" })
        ?.via,
    ).toBe("chat_update");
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

  it("counts a turn that names no chat for nobody when its trace holds two task chats", () => {
    const rows = [
      turn({ thread: "webchat:t1", trace: "a" }),
      turn({ thread: "webchat:t2", trace: "a" }),
      turn({ thread: "", trace: "a" }),
    ];
    for (const order of [rows, [...rows].reverse()]) {
      const byTask = turnsByTask(order, new Set(["t1", "t2"]));
      expect([byTask.get("t1")?.length, byTask.get("t2")?.length]).toEqual([1, 1]);
    }
  });
});

describe("depthStats", () => {
  it("counts a move up, and the task's whole cost, at the depth the task started at", () => {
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
    expect(stats.unattributed).toBe(0);
  });

  it("says how many turns it left out for a trace several task chats share", () => {
    const stats = depthStats(
      [event({ task: "t1" }), event({ task: "t2" })],
      [
        turn({ thread: "webchat:t1", trace: "a" }),
        turn({ thread: "webchat:t2", trace: "a" }),
        turn({ thread: "", trace: "a" }),
      ],
      null,
    );
    expect(stats.unattributed).toBe(1);
    expect(statsMarkdown(stats, { since: "2026-12-07", instances: 1 })).toContain(
      "1 model turn(s) left out",
    );
    // Their totals would be short: no cost, no known calls.
    expect(stats.tasks.map((task) => [task.usd, task.callsKnown])).toEqual([
      [null, false],
      [null, false],
    ]);
  });

  it("counts a trace shared with a task started before the window as shared", () => {
    const stats = depthStats(
      // t0 started earlier: only its move is in the window.
      [event({ task: "t0", via: "chat_send", depth: "deep" }), event({ task: "t1" })],
      [
        turn({ thread: "webchat:t0", trace: "a" }),
        turn({ thread: "webchat:t1", trace: "a" }),
        turn({ thread: "", trace: "a" }),
      ],
      null,
    );
    expect(stats.tasks.map((task) => [task.task, task.usd])).toEqual([["t1", null]]);
    expect(stats.unattributed).toBe(1);
  });

  it("leaves out a task whose start is not in the window", () => {
    const stats = depthStats([event({ via: "chat_send", depth: "deep" })], [turn({})], null);
    expect(stats.tasks).toHaveLength(0);
  });

  it("counts a deep task within the fast calls so far, of those whose calls are known", () => {
    const stats = depthStats(
      ["t1", "t2", "t3", "t4"].map((task) => event({ task, depth: "deep" })),
      [
        turn({ thread: "webchat:t1", calls: 3 }),
        turn({ thread: "webchat:t2", trace: "x", calls: 40 }),
        // A turn whose provider gave no count, and a task with no turn yet, tell nothing.
        turn({ thread: "webchat:t4", trace: "y", calls: 0 }),
      ],
      null,
    );
    expect(stats.byStart.find((row) => row.depth === "deep")?.endedFast).toEqual({
      fast: 1,
      known: 2,
    });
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
    expect(statsMarkdown(stats, { since: "2026-12-07", instances: 1 })).toContain(
      "| standard | 2 | $2.00 / $2.00 / $2.00 (1 priced) |",
    );
  });

  it("prices no task with a turn its provider did not account for, or with no turn yet", () => {
    const stats = depthStats(
      [event({ task: "t1" }), event({ task: "t2" }), event({ task: "t3" })],
      [
        turn({ thread: "webchat:t1", accounted: false, costUsd: 0 }),
        turn({ thread: "webchat:t3", trace: "x", costUsd: 1 }),
      ],
      null,
    );
    expect(stats.tasks.map((task) => task.usd)).toEqual([null, null, 1]);
    const standard = stats.byStart.find((row) => row.depth === "standard")!;
    expect(standard).toMatchObject({ tasks: 3, usd: { mean: 1, priced: 1 } });
  });

  it("counts a task as redone by a later one from the same chat on a like name, not by a split of the same request", () => {
    const info = new Map<string, TaskInfo>([
      ["t1", { title: "调研：任务分档的业界做法", messages: ["c1:m1"] }],
      ["t2", { title: "任务分档的业界做法（第二轮调研）", messages: ["c1:m2"] }],
      ["t3", { title: "写周报", messages: ["c1:m3"] }],
      ["t4", { title: "调研：任务分档的业界做法 第二部分", messages: ["c1:m3"] }],
      ["t5", { title: "写周报 改", messages: ["c1:m3"] }],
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
    expect(stats.byStart.find((row) => row.depth === "standard")?.redone).toEqual({
      redone: 1,
      named: 3,
    });
    expect(stats.byStart.find((row) => row.depth === "quick")?.redone).toEqual({
      redone: 0,
      named: 2,
    });
  });

  it("rates redos only among the tasks the database names", () => {
    const info = new Map<string, TaskInfo>([
      ["t1", { title: "fix the login bug", messages: ["c1:m1"] }],
      ["t2", { title: "fix the login bug again", messages: ["c1:m2"] }],
    ]);
    const others = ["a", "b", "c", "d"].map((task) =>
      event({ task, concierge: "elsewhere", at: HOUR }),
    );
    const stats = depthStats(
      [event({ task: "t1", at: 0 }), event({ task: "t2", at: HOUR }), ...others],
      [],
      info,
    );
    const standard = stats.byStart.find((row) => row.depth === "standard")!;
    expect(standard).toMatchObject({ tasks: 6, redone: { redone: 1, named: 2 } });
    expect(statsMarkdown(stats, { since: "2026-12-07", instances: 2 })).toContain(
      "| 1 (50%) of 2 named |",
    );
  });

  it("counts no redo past the window", () => {
    const info = new Map<string, TaskInfo>([
      ["t1", { title: "fix the login bug", messages: ["c1:m1"] }],
      ["t2", { title: "fix the login bug", messages: ["c1:m2"] }],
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
      ["t1", { title: "fix the login bug", messages: ["c1:m1"] }],
      ["t2", { title: "fix the login bug again", messages: ["c1:m2"] }],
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
      "| standard | 2 | $0.50 / $0.50 / $0.50 (1 priced) | 0 (0%) | 1 (50%) | – |",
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
