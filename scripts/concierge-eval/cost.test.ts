import { describe, expect, it } from "@rstest/core";
import { type ScenarioRun, costOverview } from "./baseline-report.js";
import {
  type CostRow,
  costGap,
  costSql,
  queriedBeforeWakeReply,
  requestCost,
  turnUsd,
} from "./cost.js";

const turn = (over: Partial<CostRow>): CostRow => ({
  trace: "t1",
  name: "model.turn",
  thread: "webchat:c",
  model: "claude-opus-5-5",
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  output: 0,
  calls: 1,
  costUsd: 0,
  turn: "",
  accounted: true,
  ...over,
});

describe("turnUsd", () => {
  it("prices each token kind at Rome's rates", () => {
    // Opus 5.5: $5 input, $25 output, cache read 0.1x, cache write 1.25x per million.
    const usd = turnUsd(
      turn({ input: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000, output: 1_000_000 }),
    );
    expect(usd?.input).toBeCloseTo(5);
    expect(usd?.cacheRead).toBeCloseTo(0.5);
    expect(usd?.cacheWrite).toBeCloseTo(6.25);
    expect(usd?.output).toBeCloseTo(25);
  });

  it("splits the turn's own estimate by kind, so no summed turn reads as long-context", () => {
    // Two GPT requests of 200k each: neither is long-context, though the turn's
    // tokens add up to 400k. The provider priced them request by request.
    const row = turn({ model: "gpt-6.3-astra", input: 400_000, output: 2_000, costUsd: 3.28 });
    const usd = turnUsd(row);
    // Base rates: $8 input, $40 output per million.
    expect(usd?.input).toBeCloseTo(3.2);
    expect(usd?.output).toBeCloseTo(0.08);
    // Without the estimate the kinds stay at base rates, never long-context ones.
    expect(turnUsd({ ...row, costUsd: 0 })?.input).toBeCloseTo(3.2);
  });

  it("has no price for a model without rates", () => {
    expect(turnUsd(turn({ model: "llama-3" }))).toBeNull();
    // A model the pricing table knows needs no list of its own here.
    expect(turnUsd(turn({ model: "muse-spark-1.1", input: 1 }))).not.toBeNull();
  });
});

describe("requestCost", () => {
  it("splits the Concierge's turns from its tasks', a subagent's with its task", () => {
    const cost = requestCost(
      [
        turn({ input: 10, output: 5, calls: 2 }),
        turn({ trace: "t2", thread: "webchat:c", input: 20, calls: 3 }),
        { ...turn({ trace: "t3", thread: "webchat:task" }), name: "agent:main" },
        turn({ trace: "t3", thread: "webchat:task", cacheRead: 100, calls: 0 }),
        // A subagent names no chat: it counts for the task whose trace it ran in.
        turn({ trace: "t3", thread: "", model: "claude-haiku-4-5", output: 7 }),
      ],
      "c",
      ["task"],
    );
    expect(cost.concierge.tokens).toEqual({ input: 30, cacheRead: 0, cacheWrite: 0, output: 5 });
    expect(cost.concierge.turns).toBe(2);
    expect(cost.concierge.calls).toBe(5);
    expect(cost.task.tokens).toEqual({ input: 0, cacheRead: 100, cacheWrite: 0, output: 7 });
    // A turn whose provider gave no count is one call.
    expect(cost.task.calls).toBe(2);
    expect(cost.total.turns).toBe(4);
    expect(cost.total.usd?.total).toBeCloseTo(
      (cost.concierge.usd?.total ?? 0) + (cost.task.usd?.total ?? 0),
    );
    expect(cost.models).toEqual(["claude-haiku-4-5", "claude-opus-5-5"]);
  });

  it("leaves out the turns it is told to skip, such as a chat's setup messages", () => {
    const cost = requestCost(
      [turn({ turn: "setup", input: 45_000 }), turn({ turn: "ask", input: 10 })],
      "c",
      [],
      ["setup"],
    );
    expect(cost.concierge.tokens.input).toBe(10);
    expect(cost.concierge.turns).toBe(1);
  });

  it("prices no side that ran on a model without rates", () => {
    const cost = requestCost([turn({ model: "llama-3", input: 1 })], "c", []);
    expect(cost.concierge.usd).toBeNull();
    expect(cost.task.usd?.total).toBe(0);
  });
});

describe("requestCost on shared traces", () => {
  it("leaves out another chat's turns, though they share a trace", () => {
    const cost = requestCost(
      [
        turn({ input: 400_000 }),
        { ...turn({ thread: "webchat:task" }), name: "agent:main" },
        turn({ thread: "webchat:task", input: 200_000 }),
        // Another chat's relay, delivered in the same flush.
        turn({ thread: "webchat:other", input: 200_000 }),
      ],
      "c",
      ["task"],
    );
    expect(cost.total.usd?.total).toBeCloseTo(3);
    expect(cost.total.turns).toBe(2);
  });

  it("counts a subagent for the chat its thread key leads to, and only its own", () => {
    const cost = requestCost(
      [
        turn({ input: 200_000 }),
        turn({ trace: "t2", thread: "webchat:task", input: 200_000 }),
        turn({ trace: "t2", thread: "webchat:task:subagent:a1", input: 200_000 }),
        // Another play's subagent, keyed and not, on a trace this play shares.
        turn({ thread: "webchat:other:subagent:b2", input: 200_000 }),
        turn({ thread: "", input: 200_000 }),
      ],
      "c",
      ["task"],
    );
    // $1 Concierge, $1 task and $1 subagent: a third each, not half.
    expect(cost.concierge.usd?.total).toBeCloseTo(1);
    expect(cost.task.usd?.total).toBeCloseTo(2);
  });
});

describe("costGap", () => {
  it("prices no play rome-obs holds none of", () => {
    expect(costGap([], "c", [], [])).toBe("no model spans");
  });

  it("prices no play whose timed turn or task has no model span", () => {
    const rows = [turn({ turn: "ask" })];
    expect(costGap(rows, "c", [], ["ask", "relay"])).toBe("no model spans for 1 timed turn(s)");
    expect(costGap(rows, "c", ["task"], ["ask"])).toBe("no model spans for 1 task chat(s)");
    expect(costGap([...rows, turn({ thread: "webchat:task" })], "c", ["task"], ["ask"])).toBeNull();
  });

  it("prices no play with a turn the provider never accounted for", () => {
    expect(costGap([turn({ turn: "ask", accounted: false })], "c", [], ["ask"])).toBe(
      "1 model turn(s) without the provider's accounting",
    );
  });

  it("asks no span of a setup turn", () => {
    expect(costGap([turn({ turn: "ask" })], "c", [], ["setup", "ask"], ["setup"])).toBeNull();
  });
});

describe("wake query evidence", () => {
  it("requires a completed query in the reporting turn before the reply", () => {
    const action = turn({ turn: "wake", name: "action:core:personal_data_query", queriedAt: 99 });
    expect(queriedBeforeWakeReply([action], "c", "wake", 100)).toBe(true);
    for (const rows of [
      [],
      [turn({ turn: "wake" })],
      [{ ...action, turn: "initial" }],
      [{ ...action, thread: "webchat:other" }],
      [{ ...action, queriedAt: 101 }],
    ])
      expect(queriedBeforeWakeReply(rows, "c", "wake", 100)).toBe(false);
    expect(requestCost([action], "c", []).total.calls).toBe(0);
  });
});

describe("costSql", () => {
  it("reads the chats' model turns and the agent spans that place them", () => {
    const sql = costSql(["c'1", "t"], "2026-12-21T06:00:00.000Z");
    expect(sql).toContain("'webchat:c1','webchat:t'");
    expect(sql).toContain("toDateTime64('2026-12-21 06:00:00.000', 3)");
    expect(sql).toContain(
      "SpanName = 'action:core:personal_data_query' AND lower(StatusCode) = 'ok'",
    );
    expect(sql).toContain("SpanName = 'model.turn' OR SpanName LIKE 'agent:%'");
  });
});

describe("costOverview", () => {
  const play = (config: string, conciergeUsdInput: number): ScenarioRun => ({
    id: "task-simple",
    row: "simple-task",
    config,
    model: "openai/gpt-6.3-astra",
    effort: "low",
    run: 1,
    chatId: "c",
    seconds: 60,
    resultMs: 50_000,
    // The relay turn, whose first message the waits time.
    turns: [
      {
        chatId: "c",
        turnId: "relay",
        trigger: "system",
        model: null,
        effort: "medium",
        session: "warm",
        startMs: null,
        workingMs: null,
        reactedMs: null,
        firstSayMs: 9000,
        ackMs: 9000,
        durationMs: 10_000,
        modelCalls: 2,
        toolCalls: 1,
        tools: { say: 1 },
        contextTokens: null,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        failed: false,
        at: "",
      },
    ],
    notes: [],
    verdict: null,
    transcript: [],
    taskPath: {
      toChatStartMs: 6000,
      taskStartGapMs: 1000,
      taskOpenMs: null,
      taskTurnsMs: null,
      taskTurns: 1,
      taskModel: null,
      subagentCalls: [],
      readCalls: 0,
      tools: {},
      relayWaitMs: 2300,
      relayFirstSayMs: 9000,
    },
    cost: requestCost(
      [
        turn({ input: conciergeUsdInput * 200_000, calls: 2 }),
        turn({ trace: "t2", thread: "webchat:task", input: 200_000 }),
      ],
      "c",
      ["task"],
    ),
  });

  it("gives each configuration its cost per request, its calls and its waits", () => {
    const md = costOverview([play("before", 2), play("after", 1)]).join("\n");
    expect(md).toContain("## Cost per play");
    // $2 Concierge + $1 task, so two thirds of the request.
    expect(md).toContain("| before | 1 | $2.0000 | $1.0000 | $3.0000 | 67% | 2.0 |");
    expect(md).toContain("| after | 1 | $1.0000 | $1.0000 | $2.0000 | 50% | 2.0 |");
    expect(md).toContain("| 2.00 | 7.0 / 7.0 | 2.3 / 2.3 | 9.0 / 9.0 | 0% (0/1) |");
    expect(md).toContain("| Input tok | 400k | 200k | 600k |");
  });

  it("times the relay of the task's result, not an earlier relay, and no negative saved time", () => {
    const base = play("x", 1);
    const question = { ...(base.turns[0] as ScenarioRun["turns"][number]), firstSayMs: 500 };
    const md = costOverview([
      { ...base, turns: [question, ...base.turns] },
      {
        ...base,
        taskPath: {
          ...(base.taskPath as NonNullable<ScenarioRun["taskPath"]>),
          relayFirstSayMs: -5000,
        },
      },
    ]).join("\n");
    expect(md).toContain("| 2.3 / 2.3 | 9.0 / 9.0 |");
  });

  it("takes every dollar column from the plays whose every turn was priced", () => {
    const unpriced: ScenarioRun = {
      ...play("before", 5),
      cost: requestCost(
        [
          turn({ input: 1_000_000 }),
          turn({ trace: "t2", thread: "webchat:task", model: "llama-3" }),
        ],
        "c",
        ["task"],
      ),
    };
    const md = costOverview([play("before", 2), unpriced]).join("\n");
    // Not $3.50 Concierge over a $3 total: the unpriced play stays out of both.
    expect(md).toContain("| before | 2 (1 priced) | $2.0000 | $1.0000 | $3.0000 | 67% |");
    expect(md).toContain("dollars over the 1 priced");
  });

  it("is empty when no run read its cost", () => {
    expect(costOverview([{ ...play("x", 1), cost: undefined }])).toEqual([]);
  });
});
