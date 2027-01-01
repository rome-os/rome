import { describe, expect, it } from "@rstest/core";
import type { ChatMessage } from "@/lib/chat-types";
import {
  buildChatView,
  buildRows,
  currentReplyMessages,
  interactionResultKey,
  isAwaitingApproval,
  isAwaitingGuardian,
  isLockedByCard,
  isLastTurnFailed,
  type AgentIdentity,
} from "./chat-view";

const MAIN = "M";
const CHILD = "C";
const MAIN_IDENTITY: AgentIdentity = { name: "Main", iconUrl: null };

let seq = 0;
function mk(
  sessionId: string,
  role: ChatMessage["role"],
  turnId: string,
  blocks: unknown[],
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    id: `m${seq++}`,
    sessionId,
    turnId,
    role,
    content: JSON.stringify(blocks),
    createdAt: new Date(0).toISOString(),
    ...extra,
  };
}

describe("buildChatView", () => {
  it("shows the main session's transcript and its identity", () => {
    const messages = new Map<string, ChatMessage[]>([
      [
        MAIN,
        [
          mk(MAIN, "user", "t1", [{ type: "text", content: "do X" }]),
          mk(MAIN, "assistant", "t1", [{ type: "text", content: "done" }]),
        ],
      ],
      [CHILD, [mk(CHILD, "assistant", "c1", [{ type: "text", content: "elsewhere" }])]],
    ]);
    const v = buildChatView(messages, MAIN, MAIN_IDENTITY);
    expect(v.displayMessages.map((m) => m.sessionId)).toEqual([MAIN, MAIN]);
    expect(v.identityBySession.get(MAIN)).toBe(MAIN_IDENTITY);
  });

  it("keys a resolved interaction by session and toolUseId", () => {
    const messages = new Map<string, ChatMessage[]>([
      [
        MAIN,
        [
          mk(MAIN, "assistant", "t1", [
            { type: "pending_interaction", toolUseId: "h1", appId: "x", render: {} },
          ]),
          mk(MAIN, "user", "t2", [
            { type: "interaction_result", toolUseId: "h1", output: { ok: 1 } },
          ]),
        ],
      ],
    ]);
    const v = buildChatView(messages, MAIN, MAIN_IDENTITY);
    expect(v.interactionResults.get(interactionResultKey(MAIN, "h1"))).toEqual({ ok: 1 });
    expect(v.interactionResults.get("h1")).toBeUndefined();
  });

  const questionCard = (toolUseId: string) => ({
    type: "pending_interaction",
    toolUseId,
    appId: "core",
    render: {
      kind: "inline",
      componentId: "question-card",
      builtin: true,
      props: { questions: [] },
    },
  });

  it("auto-dismisses an open ask_question card when the guardian replies in chat", () => {
    const messages = new Map<string, ChatMessage[]>([
      [
        MAIN,
        [
          mk(MAIN, "user", "t1", [{ type: "text", content: "go" }]),
          mk(MAIN, "assistant", "t2", [questionCard("q_0")]),
          // Typed reply instead of using the card → auto-dismiss.
          mk(MAIN, "user", "t3", [{ type: "text", content: "actually do Y instead" }]),
        ],
      ],
    ]);
    const v = buildChatView(messages, MAIN, MAIN_IDENTITY);
    expect(v.interactionResults.get(interactionResultKey(MAIN, "q_0"))).toEqual({
      dismissed: true,
    });
  });

  const aiToolsCard = (toolUseId: string) => ({
    type: "pending_interaction",
    toolUseId,
    appId: "core",
    render: { kind: "inline", componentId: "ai-tools-card", builtin: true, props: {} },
  });

  // The connect-AI card resolves itself once a provider signs in. Typing in the
  // composer re-shows it, so an earlier copy left open would submit a second
  // `{ connected: true }` and push the welcome script past the step the
  // guardian is on.
  it("auto-dismisses an open connect-AI card when the guardian replies in chat", () => {
    const messages = new Map<string, ChatMessage[]>([
      [
        MAIN,
        [
          mk(MAIN, "assistant", "t1", [aiToolsCard("c_0")]),
          mk(MAIN, "user", "t2", [{ type: "text", content: "what counts as connected?" }]),
          mk(MAIN, "assistant", "t3", [aiToolsCard("c_1")]),
        ],
      ],
    ]);
    const v = buildChatView(messages, MAIN, MAIN_IDENTITY);
    expect(v.interactionResults.get(interactionResultKey(MAIN, "c_0"))).toEqual({
      dismissed: true,
    });
    // The card the guardian is actually looking at stays interactive.
    expect(v.interactionResults.get(interactionResultKey(MAIN, "c_1"))).toBeUndefined();
  });

  it("keeps a real card answer over auto-dismiss, and leaves unanswered cards open", () => {
    const messages = new Map<string, ChatMessage[]>([
      [
        MAIN,
        [
          mk(MAIN, "assistant", "t1", [questionCard("q_0")]),
          // Resolving the card is parts-only (no text block) → not a chat reply.
          mk(MAIN, "user", "t2", [
            {
              type: "interaction_result",
              toolUseId: "q_0",
              output: { answers: [{ questionId: "a", value: "x" }] },
            },
          ]),
          // A still-open card with no later typed reply stays interactive.
          mk(MAIN, "assistant", "t3", [questionCard("q_1")]),
        ],
      ],
    ]);
    const v = buildChatView(messages, MAIN, MAIN_IDENTITY);
    expect(v.interactionResults.get(interactionResultKey(MAIN, "q_0"))).toEqual({
      answers: [{ questionId: "a", value: "x" }],
    });
    expect(v.interactionResults.get(interactionResultKey(MAIN, "q_1"))).toBeUndefined();
  });
});

describe("buildRows", () => {
  it("groups same-turn assistant messages under one speaker row", () => {
    const messages = new Map<string, ChatMessage[]>([
      [
        MAIN,
        [
          mk(MAIN, "user", "t1", [{ type: "text", content: "do X" }]),
          mk(MAIN, "assistant", "t2", [{ type: "text", content: "working" }]),
          mk(MAIN, "assistant", "t2", [{ type: "text", content: "narration" }]),
        ],
      ],
    ]);
    const v = buildChatView(messages, MAIN, MAIN_IDENTITY);
    const rows = buildRows(v.displayMessages, v.identityBySession, MAIN_IDENTITY, {
      runningTurnId: null,
      isStreaming: false,
    });
    expect(rows.map((r) => r.kind)).toEqual(["user", "agent"]);
    const mainTurn = rows[1];
    // Both messages of turn t2 collapse into one row.
    expect(mainTurn.kind === "agent" && mainTurn.messages).toHaveLength(2);
    expect(mainTurn.kind === "agent" && mainTurn.identity.name).toBe("Main");
  });

  it("keeps a multi-assistant turn as one row regardless of where its trace sits", () => {
    const idMap = new Map([[MAIN, MAIN_IDENTITY]]);
    const summary = { distinctApps: [], totalSteps: 1, invocationCounts: {} };
    const trace = mk(MAIN, "trace", "t1", [], { traceSummary: summary });
    const a1 = mk(MAIN, "assistant", "t1", [{ type: "text", content: "one" }]);
    const a2 = mk(MAIN, "assistant", "t1", [{ type: "text", content: "two" }]);
    // trace before / between / after the two assistant replies of the same turn.
    for (const order of [
      [trace, a1, a2],
      [a1, trace, a2],
      [a1, a2, trace],
    ]) {
      const rows = buildRows(order, idMap, MAIN_IDENTITY, {
        runningTurnId: null,
        isStreaming: false,
      });
      const agentRows = rows.filter((r) => r.kind === "agent");
      expect(agentRows).toHaveLength(1); // one turn → one header, never split by the trace
      expect(agentRows[0].kind === "agent" && agentRows[0].messages).toHaveLength(2);
      expect(agentRows[0].kind === "agent" && agentRows[0].trace).toBe(trace); // trace as subtitle
    }
  });
});

describe("buildRows model switch notice", () => {
  const idMap = new Map([[MAIN, MAIN_IDENTITY]]);
  const turn = (sessionId: string, turnId: string, model?: string) => [
    mk(sessionId, "user", turnId, [{ type: "text", content: `ask ${turnId}` }]),
    mk(sessionId, "trace", turnId, [], {
      traceSummary: {
        distinctApps: [],
        totalSteps: 0,
        invocationCounts: {},
        ...(model ? { model } : {}),
      },
    }),
    mk(sessionId, "assistant", turnId, [{ type: "text", content: `reply ${turnId}` }]),
  ];
  const rowsOf = (messages: ChatMessage[], runningTurnId: string | null = null) =>
    buildRows(messages, idMap, MAIN_IDENTITY, { runningTurnId, isStreaming: !!runningTurnId });

  it("puts a notice before the first turn that ran on another model", () => {
    const rows = rowsOf([
      ...turn(MAIN, "t1", "claude-sonnet-5-5"),
      ...turn(MAIN, "t2", "claude-sonnet-5-5"),
      ...turn(MAIN, "t3", "gpt-6-luna"),
      ...turn(MAIN, "t4", "gpt-6-luna"),
    ]);
    expect(rows.map((r) => r.kind)).toEqual([
      "user",
      "agent",
      "user",
      "agent",
      "model_switch",
      "user",
      "agent",
      "user",
      "agent",
    ]);
    expect(rows[4]).toMatchObject({
      kind: "model_switch",
      model: "gpt-6-luna",
      fromModel: "claude-sonnet-5-5",
      turnId: "t3",
    });
  });

  it("stands a status line in a row of its own, even within a turn", () => {
    const line = {
      type: "status_line" as const,
      text: { en: "Paused", "zh-CN": "已暂停", "zh-TW": "已暫停" },
    };
    const text = { type: "text" as const, content: "Done" };
    const rows = rowsOf([
      mk(MAIN, "assistant", "t1", [text]),
      mk(MAIN, "assistant", "t1", [line]),
      mk(MAIN, "assistant", "t1", [text, line]),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["agent", "status_line", "agent"]);
    expect(rows[1]).toMatchObject({ line });
  });

  it("says why Rome moved the chat to another model, with no row of its own", () => {
    const quota = {
      type: "quota_switch" as const,
      reason: "model_limit" as const,
      from: "openai" as const,
      to: "openai" as const,
      fromModel: "gpt-6.1-sol",
      model: "gpt-6-luna",
    };
    const rows = rowsOf([
      ...turn(MAIN, "t1", "gpt-6.1-sol"),
      mk(MAIN, "assistant", "q1", [quota]),
      ...turn(MAIN, "t2", "gpt-6-luna"),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(["user", "agent", "model_switch", "user", "agent"]);
    expect(rows[2]).toMatchObject({ kind: "model_switch", model: "gpt-6-luna", quota });
    // The resumed turn ran on the new model: no second notice for the same move.
    expect(rows.filter((r) => r.kind === "model_switch")).toHaveLength(1);
    // Nor when the quiet turn that hit the limit stands between them.
    const failed = [
      mk(MAIN, "user", "t1b", [{ type: "text", content: "again" }]),
      mk(MAIN, "trace", "t1b", [], {
        traceSummary: { distinctApps: [], totalSteps: 0, invocationCounts: {} },
      }),
      mk(MAIN, "assistant", "t1b", [
        {
          type: "provider_failure",
          provider: "openai",
          reason: "capacity",
          card: "wait",
          followsDefault: true,
          alternatives: [],
          chatId: MAIN,
          retrying: true,
        },
      ]),
    ];
    const withQuiet = rowsOf([
      ...turn(MAIN, "t1", "gpt-6.1-sol"),
      mk(MAIN, "assistant", "q1", [quota]),
      ...failed,
      ...turn(MAIN, "t2", "gpt-6-luna"),
    ]);
    expect(withQuiet.filter((r) => r.kind === "model_switch")).toHaveLength(1);
    // The quiet turn draws no row of its own: the note, then the reply.
    expect(withQuiet.map((r) => r.kind)).toEqual([
      "user",
      "agent",
      "model_switch",
      "user",
      "user",
      "agent",
    ]);
  });

  it("shows a send a provider card explains as delivered, not failed", () => {
    const user = {
      ...mk(MAIN, "user", "t1", [{ type: "text", content: "hi" }]),
      inputState: "failed" as const,
    };
    const card = mk(MAIN, "assistant", "t1", [
      {
        type: "provider_failure",
        provider: "openai",
        reason: "quota",
        card: "wait",
        followsDefault: true,
        alternatives: [],
        chatId: MAIN,
      },
    ]);
    const [row] = rowsOf([user, card]);
    expect(row).toMatchObject({ kind: "user", message: { inputState: "consumed" } });
    const [plain] = rowsOf([user]);
    expect(plain).toMatchObject({ kind: "user", message: { inputState: "failed" } });
  });

  it("skips turns with no known model and compares within one session", () => {
    const rows = rowsOf([
      ...turn(MAIN, "t1", "gpt-6-luna"),
      ...turn(MAIN, "t2"),
      ...turn(CHILD, "c1", "claude-sonnet-5-5"),
      ...turn(MAIN, "t3", "gpt-6-luna"),
    ]);
    expect(rows.some((r) => r.kind === "model_switch")).toBe(false);
  });

  it("shows no notice for the first turn or the running turn", () => {
    const messages = [...turn(MAIN, "t1", "claude-sonnet-5-5"), ...turn(MAIN, "t2")];
    expect(rowsOf(messages, "t2").some((r) => r.kind === "model_switch")).toBe(false);
  });
});

describe("buildRows session renewal", () => {
  const idMap = new Map([[MAIN, MAIN_IDENTITY]]);
  const turn = (turnId: string, renewal?: { reason: string; sessionId: string }) => [
    mk(MAIN, "user", turnId, [{ type: "text", content: `ask ${turnId}` }]),
    mk(MAIN, "trace", turnId, [], {
      traceSummary: {
        distinctApps: [],
        totalSteps: 0,
        invocationCounts: {},
        ...(renewal ? { sessionRenewal: renewal } : {}),
      },
    }),
    mk(MAIN, "assistant", turnId, [{ type: "text", content: `reply ${turnId}` }]),
  ];

  it("draws nothing where the chat's session was replaced", () => {
    const renewal = { reason: "setup", sessionId: "runtime-2" };
    const rows = buildRows([...turn("t1"), ...turn("t2", renewal)], idMap, MAIN_IDENTITY, {
      runningTurnId: null,
      isStreaming: false,
    });

    expect(rows.map((r) => r.kind)).toEqual(["user", "agent", "user", "agent"]);
  });
});

describe("buildRows automated input line", () => {
  it("puts a line naming the source before a system turn that ran on an automated input", () => {
    const source = { type: "routine" as const, name: "Daily summary" };
    const rows = buildRows(
      [
        mk(MAIN, "trace", "t1", [], {
          traceSummary: {
            distinctApps: [],
            totalSteps: 0,
            invocationCounts: {},
            automatedInput: source,
          },
        }),
        mk(MAIN, "assistant", "t1", [{ type: "text", content: "Your summary" }]),
      ],
      new Map([[MAIN, MAIN_IDENTITY]]),
      MAIN_IDENTITY,
      { runningTurnId: null, isStreaming: false },
    );

    expect(rows.map((r) => r.kind)).toEqual(["automated_input", "agent"]);
    expect(rows[0]).toEqual({
      kind: "automated_input",
      key: "automated-input:t1",
      source,
      turnId: "t1",
    });
  });
});

describe("isLastTurnFailed", () => {
  const trace = (sessionId: string, turnId: string, turnStatus?: "completed" | "error") =>
    mk(sessionId, "trace", turnId, [], {
      traceSummary: { distinctApps: [], totalSteps: 1, invocationCounts: {}, turnStatus },
    });
  const failed = (main: ChatMessage[]) =>
    isLastTurnFailed(buildChatView(new Map([[MAIN, main]]), MAIN, MAIN_IDENTITY));

  it("reads the latest turn end", () => {
    expect(failed([trace(MAIN, "t1", "error")])).toBe(true);
    expect(failed([trace(MAIN, "t1", "error"), trace(MAIN, "t2", "completed")])).toBe(false);
    expect(failed([trace(MAIN, "t1", "completed"), trace(MAIN, "t2", "error")])).toBe(true);
    expect(failed([])).toBe(false);
  });
});

it("waits on an undecided approval from an earlier turn", () => {
  const awaiting = (status: string) => {
    const main = [
      mk(MAIN, "user", "t1", [{ type: "text", content: "email Dana" }]),
      mk(MAIN, "assistant", "t1", [
        {
          type: "approval_card",
          approvalId: "a1",
          actionName: "send",
          preview: { kind: "generic", title: "Send", summary: "To Dana" },
          status,
        },
      ]),
      mk(MAIN, "user", "t2", [{ type: "text", content: "and the weather?" }]),
      mk(MAIN, "assistant", "t2", [{ type: "text", content: "Sunny." }]),
    ];
    return isAwaitingApproval(buildChatView(new Map([[MAIN, main]]), MAIN, MAIN_IDENTITY));
  };
  expect(awaiting("pending")).toBe(true);
  expect(awaiting("approved")).toBe(false);
});

describe("isAwaitingGuardian", () => {
  const questionCard = (toolUseId: string) => ({
    type: "pending_interaction",
    toolUseId,
    appId: "core",
    render: { kind: "inline", componentId: "question-card", builtin: true, props: {} },
  });
  const appForm = (toolUseId: string) => ({
    type: "pending_interaction",
    toolUseId,
    appId: "survey",
    render: { kind: "inline", componentId: "form", props: {} },
  });
  const awaiting = (main: ChatMessage[], runningTurnId?: string) =>
    isAwaitingGuardian(buildChatView(new Map([[MAIN, main]]), MAIN, MAIN_IDENTITY), runningTurnId);

  it("is false while the last message is a widget, which nothing answers", () => {
    const widget = {
      type: "widget",
      toolUseId: "w_0",
      appId: "meals",
      componentId: "today",
      text: "Showing today's meals.",
    };
    const main = [
      mk(MAIN, "user", "t1", [{ type: "text", content: "what did I eat today?" }]),
      mk(MAIN, "assistant", "t1", [widget]),
    ];

    expect(awaiting(main)).toBe(false);
    expect(awaiting(main, "t1")).toBe(false);
    expect(isLockedByCard(buildChatView(new Map([[MAIN, main]]), MAIN, MAIN_IDENTITY), "t1")).toBe(
      false,
    );
  });

  it("is true while the last message is an unanswered card", () => {
    expect(
      awaiting([
        mk(MAIN, "user", "t1", [{ type: "text", content: "plan a trip" }]),
        mk(MAIN, "assistant", "t1", [questionCard("q_0")]),
      ]),
    ).toBe(true);
  });

  it("is true when the turn's closing text follows the card", () => {
    expect(
      awaiting([
        mk(MAIN, "user", "t1", [{ type: "text", content: "plan a trip" }]),
        mk(MAIN, "assistant", "t1", [questionCard("q_0")]),
        mk(MAIN, "assistant", "t1", [{ type: "text", content: "Choose the dates above." }], {
          turnPhase: "final",
        }),
      ]),
    ).toBe(true);
  });

  it("is false once a backend-initiated turn follows the card", () => {
    expect(
      awaiting([
        mk(MAIN, "user", "t1", [{ type: "text", content: "plan a trip" }]),
        mk(MAIN, "assistant", "t1", [questionCard("q_0")]),
        mk(MAIN, "assistant", "backend:b1", [{ type: "text", content: "Approved. Booking now." }]),
      ]),
    ).toBe(false);
  });

  it("is false while a newer turn runs that has saved nothing yet", () => {
    expect(
      awaiting(
        [
          mk(MAIN, "user", "t1", [{ type: "text", content: "plan a trip" }]),
          mk(MAIN, "assistant", "t1", [questionCard("q_0")]),
        ],
        "backend:b1",
      ),
    ).toBe(false);
  });

  it("is true while the running turn itself is parked on the card", () => {
    expect(
      awaiting(
        [
          mk(MAIN, "user", "t1", [{ type: "text", content: "plan a trip" }]),
          mk(MAIN, "assistant", "t1", [questionCard("q_0")]),
        ],
        "t1",
      ),
    ).toBe(true);
  });

  it("is true when the turn's recap follows the card", () => {
    expect(
      awaiting([
        mk(MAIN, "user", "t1", [{ type: "text", content: "plan a trip" }]),
        mk(MAIN, "assistant", "t1", [questionCard("q_0")]),
        mk(MAIN, "assistant", "t1", [
          { type: "turn_recap", turnId: "t1", content: "Asked for dates." },
        ]),
      ]),
    ).toBe(true);
  });

  it("is false once the card is answered", () => {
    expect(
      awaiting([
        mk(MAIN, "assistant", "t1", [questionCard("q_0")]),
        mk(MAIN, "user", "t2", [{ type: "interaction_result", toolUseId: "q_0", output: {} }]),
      ]),
    ).toBe(false);
  });

  it("is false once the guardian replies in chat instead", () => {
    expect(
      awaiting([
        mk(MAIN, "assistant", "t1", [questionCard("q_0")]),
        mk(MAIN, "user", "t2", [{ type: "text", content: "never mind" }]),
      ]),
    ).toBe(false);
  });

  it("ignores an app form left open further up the transcript", () => {
    expect(
      awaiting([
        mk(MAIN, "assistant", "t1", [appForm("f_0")]),
        mk(MAIN, "user", "t2", [{ type: "text", content: "skip the form" }]),
        mk(MAIN, "assistant", "t2", [{ type: "text", content: "Okay." }]),
      ]),
    ).toBe(false);
  });
});

describe("isLockedByCard", () => {
  const card = (toolUseId: string, requiresCard?: boolean) => ({
    type: "pending_interaction",
    toolUseId,
    appId: "some-app",
    render: {
      kind: "inline",
      componentId: "name-card",
      props: {},
      ...(requiresCard === undefined ? {} : { requiresCard }),
    },
  });
  const locked = (main: ChatMessage[], runningTurnId?: string) =>
    isLockedByCard(buildChatView(new Map([[MAIN, main]]), MAIN, MAIN_IDENTITY), runningTurnId);

  it("is true while a card that is the only way to answer waits", () => {
    expect(
      locked([
        mk(MAIN, "user", "t1", [{ type: "text", content: "hi" }]),
        mk(MAIN, "assistant", "t1", [card("c_0", true)]),
      ]),
    ).toBe(true);
  });

  it("stays true when a status line follows the card", () => {
    const chat = [
      mk(MAIN, "assistant", "t1", [card("c_0", true)]),
      mk(MAIN, "assistant", "call", [{ type: "status_line", text: { en: "Paused" } }]),
    ];
    expect(locked(chat)).toBe(true);
    expect(locked([...chat, mk(MAIN, "user", "t2", [{ type: "text", content: "hi" }])])).toBe(
      false,
    );
  });

  it("is false for a card typed text may replace", () => {
    expect(
      locked([
        mk(MAIN, "user", "t1", [{ type: "text", content: "hi" }]),
        mk(MAIN, "assistant", "t1", [card("c_0")]),
      ]),
    ).toBe(false);
    expect(
      locked([
        mk(MAIN, "user", "t1", [{ type: "text", content: "hi" }]),
        mk(MAIN, "assistant", "t1", [card("c_0", false)]),
      ]),
    ).toBe(false);
  });

  it("is false once the card is answered", () => {
    expect(
      locked([
        mk(MAIN, "assistant", "t1", [card("c_0", true)]),
        mk(MAIN, "user", "t2", [{ type: "interaction_result", toolUseId: "c_0", output: {} }]),
      ]),
    ).toBe(false);
  });

  it("is false while a newer turn runs that has saved nothing yet", () => {
    expect(
      locked(
        [
          mk(MAIN, "user", "t1", [{ type: "text", content: "hi" }]),
          mk(MAIN, "assistant", "t1", [card("c_0", true)]),
        ],
        "backend:b1",
      ),
    ).toBe(false);
  });
});

describe("currentReplyMessages", () => {
  for (const toolUseId of ["question", "app"]) {
    it(`retires sibling proposals when a ${toolUseId} resolution starts a new turn`, () => {
      const routine = mk(MAIN, "assistant", "proposal-turn", [
        { type: "text", content: "Routine" },
      ]);
      const app = mk(MAIN, "assistant", "proposal-turn", []);
      const view = { displayMessages: [routine, app] };
      expect(currentReplyMessages(view)).toEqual([routine, app]);
      expect(currentReplyMessages(view, "resolution-turn")).toEqual([]);
      const resolution = mk(MAIN, "user", "resolution-turn", [
        { type: "interaction_result", toolUseId, output: {} },
      ]);
      const resumed = mk(MAIN, "assistant", "resolution-turn", []);
      expect(
        currentReplyMessages({ ...view, displayMessages: [routine, app, resolution] }),
      ).toEqual([]);
      expect(
        currentReplyMessages({ ...view, displayMessages: [routine, app, resolution, resumed] }),
      ).toEqual([resumed]);
    });
  }

  it("keeps every assistant message in the current reply, not older cards", () => {
    const old = mk(MAIN, "assistant", "old", []);
    const input = mk(MAIN, "user", "current", []);
    const card = mk(MAIN, "assistant", "current", []);
    const text = mk(MAIN, "assistant", "current", []);
    const view = { displayMessages: [old, input, card, text] };
    expect(currentReplyMessages(view)).toEqual([card, text]);
    expect(currentReplyMessages(view, "unpersisted-backend-turn")).toEqual([]);
  });

  it("stops reminding as soon as the guardian sends another input, including legacy rows without turn IDs", () => {
    for (const turnId of ["turn", undefined]) {
      const card = mk(MAIN, "assistant", "turn", [], { turnId });
      const input = mk(MAIN, "user", "turn", [], { turnId });
      expect(currentReplyMessages({ displayMessages: [card, input] })).toEqual([]);
    }
  });
});

describe("buildRows reference stability", () => {
  const idMap = new Map([[MAIN, MAIN_IDENTITY]]);
  const opts = { runningTurnId: null, isStreaming: false };
  const summary = { distinctApps: [], totalSteps: 1, invocationCounts: {} };
  const turn = (turnId: string) => [
    mk(MAIN, "user", turnId, [{ type: "text", content: `ask ${turnId}` }]),
    mk(MAIN, "assistant", turnId, [{ type: "text", content: `reply ${turnId}` }]),
    mk(MAIN, "trace", turnId, [], { traceSummary: summary }),
  ];

  it("hands back the same row objects when the messages are the same", () => {
    const messages = [...turn("t1"), ...turn("t2")];
    const first = buildRows(messages, idMap, MAIN_IDENTITY, opts);
    const second = buildRows(messages, new Map(idMap), { ...MAIN_IDENTITY }, opts);

    expect(second).toHaveLength(first.length);
    second.forEach((row, index) => expect(row).toBe(first[index]));
  });

  it("builds only the row of a message that arrives", () => {
    const messages = [...turn("t1"), ...turn("t2")];
    const before = buildRows(messages, idMap, MAIN_IDENTITY, opts);
    const arrived = mk(MAIN, "user", "t3", [{ type: "text", content: "ask t3" }]);
    const after = buildRows([...messages, arrived], idMap, MAIN_IDENTITY, {
      ...opts,
      runningTurnId: "t3",
      isStreaming: true,
    });

    expect(after).toHaveLength(before.length + 1);
    before.forEach((row, index) => expect(after[index]).toBe(row));
  });

  it("renews a turn's row when a message joins it, and no other", () => {
    const messages = [...turn("t1"), ...turn("t2")];
    const before = buildRows(messages, idMap, MAIN_IDENTITY, opts);
    const second = mk(MAIN, "assistant", "t2", [{ type: "text", content: "more" }]);
    const after = buildRows([...messages, second], idMap, MAIN_IDENTITY, opts);

    expect(after).toHaveLength(before.length);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).toBe(before[2]);
    expect(after[3]).not.toBe(before[3]);
  });

  it("renews a row whose message was replaced, or whose agent is named differently", () => {
    const messages = turn("t1");
    const before = buildRows(messages, idMap, MAIN_IDENTITY, opts);

    const renamedIdentity = { name: "Renamed", iconUrl: null };
    const renamed = buildRows(messages, new Map([[MAIN, renamedIdentity]]), renamedIdentity, opts);
    expect(renamed[0]).toBe(before[0]);
    expect(renamed[1]).not.toBe(before[1]);

    const edited = [messages[0], { ...messages[1], content: "[]" }, messages[2]];
    const replaced = buildRows(edited, idMap, MAIN_IDENTITY, opts);
    expect(replaced[0]).toBe(before[0]);
    expect(replaced[1]).not.toBe(before[1]);
  });

  it("keeps a model-switch notice while its turn and models stand", () => {
    const withModel = (turnId: string, model: string) => [
      mk(MAIN, "user", turnId, [{ type: "text", content: `ask ${turnId}` }]),
      mk(MAIN, "trace", turnId, [], { traceSummary: { ...summary, model } }),
      mk(MAIN, "assistant", turnId, [{ type: "text", content: `reply ${turnId}` }]),
    ];
    const messages = [...withModel("t1", "m-a"), ...withModel("t2", "m-b")];
    const first = buildRows(messages, idMap, MAIN_IDENTITY, opts);
    const second = buildRows(messages, idMap, MAIN_IDENTITY, opts);

    expect(first.map((row) => row.kind)).toContain("model_switch");
    second.forEach((row, index) => expect(row).toBe(first[index]));
  });
});
