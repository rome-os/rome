import { describe, expect, it } from "@rstest/core";
import { signalsMarkdown, signalsOf } from "./compare-signals.js";
import type { TimedTurn } from "./timing.js";

const line = (message: string, data: Record<string, unknown>) =>
  JSON.stringify({ level: "info", message, data });

const turn = (trigger: "guardian" | "system", over: Partial<TimedTurn> = {}): TimedTurn => ({
  chatId: "c1",
  turnId: "t",
  trigger,
  model: null,
  effort: trigger === "system" ? "high" : "low",
  session: "warm",
  startMs: 0,
  workingMs: 0,
  reactedMs: null,
  firstSayMs: null,
  ackMs: null,
  durationMs: 1000,
  modelCalls: 1,
  toolCalls: 0,
  tools: {},
  contextTokens: null,
  inputTokens: 10,
  cacheReadTokens: 100,
  cacheWriteTokens: 0,
  outputTokens: 5,
  failed: false,
  at: "",
  ...over,
});

describe("signalsOf", () => {
  const logs = [
    line("concierge.answer_forward", {
      chatId: "c1",
      taskChatId: "k1",
      resultKind: "deliverable",
      personWrote: false,
      sent: true,
    }),
    line("concierge.answer_forward", {
      chatId: "c1",
      taskChatId: "k1",
      resultKind: "revision",
      personWrote: false,
      sent: false,
    }),
    line("concierge.answer_forward", {
      chatId: "c1",
      taskChatId: "k1",
      resultKind: "revision",
      personWrote: true,
      sent: true,
    }),
    line("concierge.answer_forward", {
      chatId: "other",
      taskChatId: "k9",
      resultKind: "deliverable",
      personWrote: false,
      sent: true,
    }),
    line("concierge.milestone", { chatId: "k1", taskId: "x", kind: "plan_set" }),
    line("concierge.milestone", { chatId: "k9", taskId: "y", kind: "plan_set" }),
    "not json",
  ].join("\n");

  it("counts this chat's forwards by kind and the non-deliverables a person's message let through", () => {
    const s = signalsOf(logs, "c1", ["k1"], [], [1]);
    expect(s.forwards).toEqual({
      deliverable: { sent: 1, refused: 0, letThrough: 0 },
      revision: { sent: 1, refused: 1, letThrough: 1 },
    });
    expect(s.milestones).toEqual({ plan_set: 1 });
  });

  it("splits the turns by trigger and counts chat_send", () => {
    const s = signalsOf(
      "",
      "c1",
      [],
      [
        turn("guardian"),
        turn("system", { durationMs: 3000, tools: { chat_send: 2 } }),
        turn("system", { durationMs: 5000, outputTokens: 15 }),
      ],
      [],
    );
    expect(s.turns.guardian).toMatchObject({ n: 1, efforts: ["low"], promptTok: 110 });
    expect(s.turns.system).toMatchObject({ n: 2, efforts: ["high"], p50Ms: 3000, outTok: 10 });
    expect(s.chatSends).toBe(2);
    expect(signalsMarkdown([{ id: "p", config: "c", run: 1, signals: s }])).toContain(
      "2 @ high: p50 3.0s, 110 in, 10 out",
    );
  });

  it("counts starts, instruction writes, decisions and checked answers", () => {
    const s = signalsOf(
      [
        line("concierge.instructions", { chatId: "c1", notes: true, decisions: 1 }),
        line("concierge.instructions", { chatId: "other", notes: false, decisions: 0 }),
        line("concierge.decided", { chatId: "c1", taskChatId: "k1" }),
      ].join("\n"),
      "c1",
      ["k1"],
      [
        turn("guardian", { tools: { chat_start: 2 } }),
        turn("system", { tools: { chat_start: 1 } }),
      ],
      [],
      [
        "Done.\n\nChecked: a fresh subagent ran the tests, all pass.",
        "**检查：** 通过",
        "No check.",
      ],
    );
    expect(s).toMatchObject({ tasksStarted: 3, instructionWrites: 1, decided: 1, checked: 2 });
  });
});
