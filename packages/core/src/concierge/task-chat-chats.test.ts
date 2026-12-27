import { beforeEach, describe, expect, it } from "@rstest/core";
import type { ChatRef } from "../chats/storage/place.js";
import { TurnLinks } from "../sessions/turn-links.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { speakerFixture } from "../test/speakers.js";
import {
  answerTextIn,
  chatsTaskChatMessages,
  finalAnswer,
  hasText,
  latestSaid,
  taskChatPlace,
} from "./task-chat.js";

// A task chat read from Chats, the way Concierge reads it: chat_read's latest
// messages, and the latest answer the task events quote.

describe("chatsTaskChatMessages", () => {
  let testDb: TestDb;
  let chat: ChatRef;
  let fixture: ReturnType<typeof speakerFixture>;

  beforeEach(() => {
    testDb = createTestDb();
    fixture = speakerFixture(testDb.db);
    chat = fixture.chat("webchat", "task-1", "dm", "Flights");
    fixture.speaker({ id: "task-1", chat, accountId: "guardian", createdAt: new Date(0) });
  });

  function say(id: string, at: number, fromRome: boolean, parts: unknown[]) {
    return fixture.say({
      id,
      chat,
      from: fromRome ? "agent:main" : "guardian",
      agent: fromRome ? "main" : null,
      parts,
      at: new Date(at * 1000),
    });
  }

  const text = (content: string, turnPhase?: string) => ({
    type: "text",
    content,
    ...(turnPhase ? { turnPhase } : {}),
  });
  const card = { type: "pending_interaction", interaction: { kind: "question" } };
  const messages = () => chatsTaskChatMessages(testDb.db);
  const latestAnswer = async () =>
    (
      await latestSaid(
        messages(),
        taskChatPlace("task-1"),
        1,
        (message) => message.direction === "fromRome" && hasText(message),
      )
    )[0];

  it("reads the latest messages oldest first, each as its text without the narration", async () => {
    say("q", 1, false, [text("Find flights")]);
    say("a", 2, true, [text("Checking the fares.", "commentary"), text("3 options", "final")]);
    say("card", 3, true, [card]);

    const said = await latestSaid(messages(), taskChatPlace("task-1"), 5, hasText);

    expect(said.map((message) => [message.id, message.direction, message.body.text])).toEqual([
      ["q", "toRome", "Find flights"],
      ["a", "fromRome", "3 options"],
    ]);
    // A person's message names the account that wrote it, and an agent's names none.
    expect(said.map((message) => message.saidBy?.account.id)).toEqual(["guardian", undefined]);
  });

  it("pages past pending and cancelled inputs without disclosing them in chat_read", async () => {
    const links = new TurnLinks(testDb.db);
    links.prompt(say("first", 1, false, [text("delivered")]), "task-1", "earlier", "consumed");
    const states = ["queued", "submitted", "accepted", "cancelled"] as const;
    for (let i = 0; i < 50; i++) {
      const state = states[i % states.length]!;
      links.prompt(
        say(`private-${i}`, i + 2, false, [text("not for this model")]),
        "task-1",
        null,
        state,
        state === "cancelled" ? "google/gemini-3.8-flash" : undefined,
      );
    }
    const said = await latestSaid(messages(), taskChatPlace("task-1"), 5, hasText);
    expect(said.map((m) => m.body.text)).toEqual(["delivered"]);
  });

  it("finds the latest answer behind more than a page of lines without text", async () => {
    say("q", 1, false, [text("Find flights")]);
    say("a", 2, true, [text("3 options")]);
    for (let i = 0; i < 40; i++) say(`card-${i}`, 3 + i, true, [card]);

    expect((await latestAnswer())?.body.text).toBe("3 options");
  });

  it("reads Concierge's follow-up as input to the task, not as its answer", async () => {
    say("q", 1, false, [text("Find flights")]);
    say("a", 2, true, [text("3 options")]);
    const followUp = fixture.say({
      id: "follow-up",
      chat,
      from: "agent:concierge",
      agent: "concierge",
      parts: [text("Only direct ones, please")],
      at: new Date(3_000),
    });
    new TurnLinks(testDb.db).prompt(followUp, "task-1", "turn-2");

    const said = await latestSaid(messages(), taskChatPlace("task-1"), 5, hasText);
    expect(said.map((message) => [message.id, message.direction])).toEqual([
      ["q", "toRome"],
      ["a", "fromRome"],
      ["follow-up", "toRome"],
    ]);
    expect((await latestAnswer())?.body.text).toBe("3 options");
  });

  describe("finalAnswer", () => {
    const agentCard = (text: string) => ({
      type: "widget",
      toolUseId: `call-${text}`,
      appId: "core",
      text,
      ui: { components: [{ id: "root", component: "Text", text }] },
    });
    const final = () => finalAnswer(messages(), taskChatPlace("task-1"));
    const links = () => new TurnLinks(testDb.db);
    /** The guardian's prompt that woke `turn`. */
    const ask = (id: string, at: number, turn: string) =>
      links().prompt(said(id, at, false, [text(id)]), "task-1", turn);
    /** What the agent said in `turn`. */
    const answer = (id: string, at: number, turn: string, parts: unknown[]) =>
      links().answer(said(id, at, true, parts), "task-1", turn);
    function said(id: string, at: number, fromRome: boolean, parts: unknown[]) {
      return fixture.say({
        id,
        chat,
        from: fromRome ? "agent:main" : "guardian",
        agent: fromRome ? "main" : null,
        parts,
        at: new Date(at * 1000),
      });
    }

    it("with ownText, passes over a message whose text is only an app widget's line", async () => {
      ask("q", 1, "t1");
      answer("a", 2, "t1", [text("Hangzhou plan.")]);
      answer("w", 3, "t1", [
        { type: "widget", toolUseId: "app-call", appId: "weather", text: "Hangzhou 12°C" },
      ]);

      const read = await latestSaid(messages(), taskChatPlace("task-1"), 1, hasText);
      expect(read[0]).toMatchObject({ id: "w", widgetLinesOnly: true });
      expect((await final())?.answer?.id).toBe("w");
      const own = await finalAnswer(messages(), taskChatPlace("task-1"), { ownText: true });
      expect(own?.answer?.id).toBe("a");
      expect(own?.answer?.widgetLinesOnly).toBeUndefined();
    });

    it("with ownText, gives no older turn's answer when the latest turn said only a widget's line", async () => {
      ask("q", 1, "t1");
      answer("a", 2, "t1", [text("Yesterday's plan.")]);
      ask("q2", 3, "t2");
      answer("w", 4, "t2", [
        { type: "widget", toolUseId: "app-call", appId: "weather", text: "Hangzhou 12°C" },
      ]);

      expect(await finalAnswer(messages(), taskChatPlace("task-1"), { ownText: true })).toBeNull();
    });

    it("gives the answer with the card its turn showed, before or after it", async () => {
      ask("q", 1, "t1");
      answer("card", 2, "t1", [agentCard("Sleep 6.1 h")]);
      answer("a", 3, "t1", [text("Your summary.")]);

      const found = await final();
      expect(found?.answer?.id).toBe("a");
      expect(found?.cards).toMatchObject([
        { id: "card", card: { appId: "core", text: "Sleep 6.1 h" } },
      ]);

      ask("q2", 4, "t2");
      answer("a2", 5, "t2", [text("Today's summary.")]);
      answer("card2", 6, "t2", [agentCard("Today")]);
      expect(await final()).toMatchObject({
        answer: { id: "a2" },
        cards: [{ id: "card2", card: { text: "Today" } }],
      });
    });

    it("gives every card its turn showed, oldest first, and no earlier turn's", async () => {
      ask("q", 1, "t1");
      answer("old", 2, "t1", [agentCard("Yesterday")]);
      ask("q2", 3, "t2");
      answer("c1", 4, "t2", [agentCard("Sleep")]);
      answer("a", 5, "t2", [text("Summary.")]);
      answer("c2", 6, "t2", [agentCard("Steps")]);

      const found = await final();
      expect(found?.answer?.id).toBe("a");
      expect(found?.cards.map(({ id, card }) => [id, card.text])).toEqual([
        ["c1", "Sleep"],
        ["c2", "Steps"],
      ]);
    });

    it("makes a card the answer of a turn that showed only a card, never an earlier turn's text", async () => {
      ask("q", 1, "t1");
      answer("a", 2, "t1", [text("Yesterday's summary.")]);
      ask("q2", 3, "t2");
      answer("card", 4, "t2", [agentCard("Today")]);

      const found = await final();
      expect(found?.answer).toBeUndefined();
      expect(found?.cards.map(({ card }) => card.text)).toEqual(["Today"]);
    });

    it("never pairs an answer with an earlier turn's card when no prompt lies between them", async () => {
      // A defer wake-up or an approval's resumption answers with no prompt row.
      ask("q", 1, "t1");
      answer("old-card", 2, "t1", [agentCard("Yesterday")]);
      answer("old", 3, "t1", [text("Yesterday's summary.")]);
      answer("a", 4, "t2", [text("Checked again: nothing new.")]);

      const found = await final();
      expect(found?.answer?.id).toBe("a");
      expect(found?.cards).toEqual([]);
    });

    it("gives no card for an answer that showed none, nor for an app's card", async () => {
      ask("q", 1, "t1");
      answer("w", 2, "t1", [{ ...agentCard("Sunny"), appId: "weather" }]);
      answer("a", 3, "t1", [text("Sunny.")]);

      const found = await final();
      expect(found?.answer?.id).toBe("a");
      expect(found?.cards).toEqual([]);
    });

    it("lets a message no turn is linked to answer alone", async () => {
      ask("q", 1, "t1");
      answer("card", 2, "t1", [agentCard("Sleep")]);
      say("a", 3, true, [text("An older row.")]);

      expect(await final()).toEqual({ answer: expect.objectContaining({ id: "a" }), cards: [] });
    });
  });

  describe("cardIn", () => {
    const agentCard = (text: string, appId = "core") => ({
      type: "widget",
      toolUseId: "call-1",
      appId,
      text,
      ui: { components: [{ id: "root", component: "Text", text }] },
    });

    it("finds the card in the message keyed by its id, with the chat it is in", async () => {
      say("c1", 1, true, [agentCard("Sleep 6.1 h")]);
      expect(await messages().cardIn("c1")).toMatchObject({
        chatId: "task-1",
        card: { appId: "core", text: "Sleep 6.1 h" },
      });
    });

    it("finds no card in a text message, an app's widget, a guardian's line or an unknown key", async () => {
      say("t", 1, true, [text("3 options")]);
      say("w", 2, true, [agentCard("Sunny", "weather")]);
      say("g", 3, false, [agentCard("Sleep")]);
      for (const id of ["t", "w", "g", "missing"]) expect(await messages().cardIn(id)).toBeNull();
    });
  });

  it("reads nothing for a chat Chats does not hold", async () => {
    expect(await latestSaid(messages(), taskChatPlace("missing"), 5, hasText)).toEqual([]);
  });
});

describe("answerTextIn", () => {
  const said = (content: string, turnPhase?: string, agent?: string) => ({
    type: "text",
    content,
    ...(turnPhase ? { turnPhase } : {}),
    ...(agent ? { agent } : {}),
  });
  const tool = (name: string, agent?: string) => ({
    type: "tool_use",
    tool: name,
    input: {},
    ...(agent ? { agent } : {}),
  });

  it("reads the text after the last tool call other than show_card, narration included", () => {
    expect(
      answerTextIn([
        said("Checking.", "commentary"),
        tool("WebSearch"),
        said("| A | B |", "commentary"),
        tool("mcp__rome__show_card"),
        said("Gist.", "final"),
      ]),
    ).toBe("| A | B |\n\nGist.");
  });

  it("drops what came before any other tool call, and leaves a subagent's events out", () => {
    expect(
      answerTextIn([
        said("Draft.", "commentary"),
        tool("Read"),
        said("Answer.", "final", "main"),
        said("Subagent text.", undefined, "researcher"),
        tool("Read", "researcher"),
      ]),
    ).toBe("Answer.");
  });

  it("reads a trace as production tags it, with its root agent's canonical name", () => {
    const start = (agent: string) => ({ type: "turn_start", turnId: "t1", agent });
    expect(
      answerTextIn([
        start("core:main"),
        tool("WebSearch", "core:main"),
        said("| Day | Plan |", "commentary", "core:main"),
        said("Helper notes.", undefined, "core:researcher"),
        tool("mcp__rome__show_card", "core:main"),
        tool("Read", "core:researcher"),
        said("Gist.", "final", "core:main"),
      ]),
    ).toBe("| Day | Plan |\n\nGist.");
    // A task chat run by its own agent.
    expect(
      answerTextIn([
        start("core:coder"),
        tool("Bash", "core:coder"),
        said("Done: tests pass.", "final", "core:coder"),
      ]),
    ).toBe("Done: tests pass.");
  });

  it("leaves out narration before a subagent call, which the trace shows as subagent_start", () => {
    const root = "core:main";
    expect(
      answerTextIn([
        { type: "turn_start", turnId: "t1", agent: root },
        said("I'll dispatch three researchers.", "commentary", root),
        {
          type: "subagent_start",
          toolUseId: "call-1",
          agentName: "core:researcher",
          input: {},
          sessionId: "child",
          turnId: "child-turn",
          agent: root,
        },
        {
          type: "subagent_result",
          toolUseId: "call-1",
          agentName: "core:researcher",
          status: "completed",
          output: "notes",
          sessionId: "child",
          turnId: "child-turn",
          agent: root,
        },
        said("| Option | Cost |", "final", root),
      ]),
    ).toBe("| Option | Cost |");
  });

  it("is null for a trace with no text after its last tool call", () => {
    expect(answerTextIn([said("Checking.", "commentary"), tool("Read")])).toBeNull();
    expect(answerTextIn([])).toBeNull();
  });
});
