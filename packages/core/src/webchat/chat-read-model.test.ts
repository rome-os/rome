import { beforeEach, describe, expect, it } from "@rstest/core";
import type { ChatId } from "@rome-os/app-runtime";
import { sql } from "drizzle-orm";
import { type ChatRef, chatKey } from "../chats/storage/place.js";
import { WebChatRepository } from "./repository.js";
import { approvals, channels, romeAgentMessages, romeSessions, taskChats } from "../db/schema.js";
import { TurnLinks } from "../sessions/turn-links.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { speakerFixture } from "../test/speakers.js";
import { ChatReadModel, chatsSessionAwaitingGuardian } from "./chat-read-model.js";
import { ChatsWebChatRepository } from "./chats-webchat-repository.js";

const text = (content: string) => JSON.stringify([{ type: "text", content }]);

describe("ChatReadModel", () => {
  let testDb: TestDb;
  let repo: WebChatRepository;
  let reads: ChatReadModel;
  let links: TurnLinks;
  let fixture: ReturnType<typeof speakerFixture>;

  beforeEach(() => {
    testDb = createTestDb();
    repo = new ChatsWebChatRepository(testDb.db);
    reads = new ChatReadModel(testDb.db);
    links = new TurnLinks(testDb.db);
    fixture = speakerFixture(testDb.db);
  });

  it("shows what an automated source said under the source's name, with no account", async () => {
    await repo.createSession("automation-chat", "Automation");
    const guardian = { kind: "guardian" as const, userId: "seat", via: "cookie" as const };
    for (const [id, source, actor] of [
      ["app", "automated::1::app:daily-report", guardian],
      ["routine", "automated::0::routine:Morning briefing", guardian],
      ["concierge", "core:concierge", guardian],
      ["subagent", "coding:coding", undefined],
    ] as const) {
      await repo.recordUserInput(id, "automation-chat", text(`Status ${id}`), actor, {
        platform: "webchat",
        id: source,
      });
    }

    const transcript = (await reads.chatTranscript("automation-chat"))!;
    expect(transcript.lines).toHaveLength(4);
    for (const line of transcript.lines) {
      expect(line).toMatchObject({ role: "user", senderAccountId: null, senderName: "Automation" });
    }
  });

  /** A dashboard chat, and the agent's speaker in it, opened under `id`. */
  function dashboardChat(id: string, name = "Chat"): ChatRef {
    const chat = fixture.chat("webchat", id, "dm", name);
    fixture.speaker({ id, chat, accountId: "guardian", createdAt: new Date(0) });
    return chat;
  }

  async function traceAt(sessionId: string, id: string, turnId: string, seconds: number) {
    await repo.appendTraceBlocks({
      messageId: id,
      sessionId,
      turnId,
      startSeq: 0,
      blocks: [{ type: "turn_end", turnId, status: "completed", durationMs: 1 }],
    });
    await testDb.db
      .update(romeAgentMessages)
      .set({ createdAt: new Date(seconds * 1000) })
      .where(sql`${romeAgentMessages.id} = ${id}`);
  }

  /** The guardian's question and the agent's answer in turn `index`. */
  async function dashboardTurn(chat: ChatRef, sessionId: string, index: number, at: number) {
    const turnId = `turn-${index}`;
    const asked = fixture.say({
      id: `u-${index}`,
      chat,
      from: "guardian",
      text: `question ${index}`,
      at: new Date(at * 1000),
    });
    links.prompt(asked, sessionId, turnId);
    await traceAt(sessionId, `t-${index}`, turnId, at + 1);
    const answered = fixture.say({
      id: `a-${index}`,
      chat,
      from: "agent:main",
      agent: "main",
      text: `answer ${index}`,
      at: new Date((at + 2) * 1000),
    });
    links.answer(answered, sessionId, turnId);
  }

  describe("chatTranscript", () => {
    it("draws a dashboard chat, each line with its turn and sender, and each turn's trace", async () => {
      const chat = dashboardChat("chat-1");
      await dashboardTurn(chat, "chat-1", 0, 1_000);
      await dashboardTurn(chat, "chat-1", 1, 2_000);

      const transcript = await reads.chatTranscript("chat-1");

      expect(
        transcript?.lines.map((line) => [line.id, line.role, line.turnId, line.senderAccountId]),
      ).toEqual([
        ["u-0", "user", "turn-0", "guardian"],
        ["a-0", "assistant", "turn-0", "agent:main"],
        ["u-1", "user", "turn-1", "guardian"],
        ["a-1", "assistant", "turn-1", "agent:main"],
      ]);
      expect(transcript?.traces.map((trace) => [trace.id, trace.turnId])).toEqual([
        ["t-0", "turn-0"],
        ["t-1", "turn-1"],
      ]);
    });

    it("is null for a session that stands in no chat", async () => {
      await repo.ensureRomeSession({ id: "handoff-1", name: "Handoff", type: "handoff" } as never);

      expect(await reads.chatTranscript("handoff-1")).toBeNull();
    });

    it("shows a group two of Rome's agents are in once, each turn under its own agent", async () => {
      const now = new Date();
      await testDb.db.insert(channels).values([
        {
          id: "sales",
          connectionKind: "feishu",
          platform: "feishu",
          platformAccountId: "bot-sales",
          createdAt: now,
        },
        {
          id: "support",
          connectionKind: "feishu",
          platform: "feishu",
          platformAccountId: "bot-support",
          createdAt: now,
        },
      ]);
      const key = chatKey("feishu", "oc_launch" as ChatId);
      const chat = fixture.chat(key.platform, key.externalId, "group", "Launch");
      const sales = "channel:sales:oc_launch";
      const support = "channel:support:oc_launch";
      fixture.speaker({ id: sales, chat, accountId: "bot-sales", agentName: "sales" });
      fixture.speaker({ id: support, chat, accountId: "bot-support", agentName: "support" });
      // Wei's question reaches both bots: one line in the chat.
      const asked = fixture.say({
        id: "om_1",
        chat,
        from: "ou_wei",
        name: "Wei",
        text: "When does the price change?",
        at: now,
      });
      links.prompt(asked, sales, "sales-turn-7");
      await traceAt(sales, "sales-trace-7", "sales-turn-7", now.getTime() / 1000);
      const answered = fixture.say({
        id: "om_2",
        chat,
        from: "bot-sales",
        agent: "sales",
        text: "On the first of next month.",
        at: now,
      });
      links.answer(answered, sales, "sales-turn-7");

      const fromSales = await reads.chatTranscript(sales);
      const fromSupport = await reads.chatTranscript(support);

      expect(
        fromSales?.lines.map((line) => [
          line.role,
          line.sessionId,
          line.turnId,
          line.senderAccountId,
        ]),
      ).toEqual([
        ["user", sales, "sales-turn-7", "ou_wei"],
        ["assistant", sales, "sales-turn-7", "bot-sales"],
      ]);
      expect(fromSales?.traces.map((trace) => trace.id)).toEqual(["sales-trace-7"]);
      // Either speaker opens the same place.
      expect(fromSupport?.lines.map((line) => line.id)).toEqual(
        fromSales?.lines.map((line) => line.id),
      );
    });

    it("keeps the order lines were said in when two agents' turns interleave, and shows each once", async () => {
      const chat = fixture.chat("telegram", "-1001234567890123", "group");
      fixture.speaker({ id: "sales", chat, accountId: "bot-sales" });
      fixture.speaker({ id: "support", chat, accountId: "bot-support" });
      const line = (id: string, seconds: number, agent?: string) =>
        fixture.say({
          id,
          chat,
          from: agent ? `bot-${agent}` : "wei",
          agent: agent ?? null,
          at: new Date(seconds * 1000),
        });
      links.prompt(line("prompt-a", 1_000), "sales", "turn-a");
      links.prompt(line("prompt-b", 1_001), "support", "turn-b");
      links.answer(line("answer-a", 1_002, "sales"), "sales", "turn-a");
      links.answer(line("answer-b", 1_003, "support"), "support", "turn-b");

      const transcript = await reads.chatTranscript("sales");
      expect(transcript?.lines.map((l) => l.id)).toEqual([
        "prompt-a",
        "prompt-b",
        "answer-a",
        "answer-b",
      ]);
    });

    it("shows the trace of every turn a shown line prompted, also one drawn under another's", async () => {
      const chat = fixture.chat("telegram", "-1001234567890123", "group");
      fixture.speaker({ id: "sales", chat, accountId: "bot-sales" });
      fixture.speaker({ id: "support", chat, accountId: "bot-support" });
      const asked = fixture.say({ id: "q", chat, from: "wei", at: new Date(1_000_000) });
      links.prompt(asked, "sales", "turn-s");
      links.prompt(asked, "support", "turn-p");
      await traceAt("sales", "trace-s", "turn-s", 1_001);
      // Support's turn ended without a word in the chat.
      await traceAt("support", "trace-p", "turn-p", 1_002);

      const transcript = await reads.chatTranscript("sales");

      expect(transcript?.lines.map((l) => [l.id, l.turnId])).toEqual([["q", "turn-s"]]);
      expect(transcript?.traces.map((trace) => trace.id)).toEqual(["trace-s", "trace-p"]);
    });

    // Each of Rome's accounts records its own copy (#1670), and every message
    // recorded in the place is drawn.
    it("draws every copy each of Rome's accounts holds of a message", async () => {
      const chat = fixture.chat("telegram", "-42", "group");
      fixture.speaker({ id: "sales", chat, accountId: "bot-sales" });
      fixture.speaker({ id: "support", chat, accountId: "bot-support" });
      const heard = (id: string) =>
        fixture.say({ id, chat, from: "wei", text: "hi", at: new Date(1_000_000) });
      const mine = heard("bot-sales:5");
      const theirs = heard("bot-support:9");
      links.prompt(mine, "sales", "turn-s");
      links.prompt(theirs, "support", "turn-p");
      await traceAt("sales", "trace-s", "turn-s", 1_001);
      await traceAt("support", "trace-p", "turn-p", 1_002);

      const transcript = await reads.chatTranscript("sales");

      expect(transcript?.lines.map((l) => [l.id, l.turnId])).toEqual([
        ["bot-sales:5", "turn-s"],
        ["bot-support:9", "turn-p"],
      ]);
      expect(transcript?.traces.map((trace) => trace.id)).toEqual(["trace-s", "trace-p"]);
    });

    it("reads the traces of more turns than SQLite binds parameters", async () => {
      const chat = dashboardChat("chat-1");
      const turns = 17_000;
      testDb.db.run(sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${turns})
        INSERT INTO chat_messages (key, chat_id, sender_account_id, text, parts, said_at)
        SELECT 'u-' || i, ${chat.id}, 'guardian', 'q', '[]', i FROM n
      `);
      testDb.db.run(sql`
        INSERT INTO agent_turn_messages (message_id, session_id, turn_id, role, input_state)
        SELECT id, 'chat-1', 'turn-' || key, 'prompt', NULL FROM chat_messages
        WHERE chat_id = ${chat.id}
      `);
      await traceAt("chat-1", "t-last", `turn-u-${turns}`, turns + 1);

      const transcript = await reads.chatTranscript("chat-1");

      expect(transcript?.lines).toHaveLength(turns);
      expect(transcript?.traces.map((trace) => trace.id)).toEqual(["t-last"]);
    });

    it("draws a line no turn took as a notification, and leaves out what was said before the speaker", async () => {
      const chat = fixture.chat("telegram", "-1001234567890123", "group");
      fixture.speaker({
        id: "speaker-1",
        chat,
        accountId: "rome_bot",
        createdAt: new Date(1_000_000),
      });
      fixture.say({ id: "before", chat, from: "alice", at: new Date(999_000) });
      fixture.say({ id: "aside", chat, from: "alice", at: new Date(1_001_000) });

      const transcript = await reads.chatTranscript("speaker-1");

      expect(transcript?.lines.map((line) => [line.id, line.role, line.sessionId])).toEqual([
        ["aside", "notification", "speaker-1"],
      ]);
    });
  });

  describe("sessionTranscript", () => {
    async function setAt(id: string, seconds: number) {
      await testDb.db
        .update(romeAgentMessages)
        .set({ createdAt: new Date(seconds * 1000) })
        .where(sql`${romeAgentMessages.id} = ${id}`);
    }

    async function subagentTurn(index: number, at: number) {
      const turnId = `sub-turn-${index}`;
      await repo.addMessage(`sp-${index}`, "sub-1", "user", text(`task ${index}`), turnId);
      await traceAt("sub-1", `st-${index}`, turnId, at + 1);
      await repo.addMessage(`sa-${index}`, "sub-1", "assistant", text(`result ${index}`), turnId);
      await setAt(`sp-${index}`, at);
      await setAt(`sa-${index}`, at + 2);
    }

    it("draws a subagent's turns from its own prompt, answer and trace, in the order they were said", async () => {
      await repo.ensureRomeSession({ id: "sub-1", name: "Sub", type: "subagent" } as never);
      for (let index = 0; index < 3; index += 1) await subagentTurn(index, 1_000 + index * 10);

      const transcript = await reads.sessionTranscript("sub-1");
      expect(transcript.lines.map((line) => [line.id, line.role])).toEqual([
        ["sp-0", "user"],
        ["sa-0", "assistant"],
        ["sp-1", "user"],
        ["sa-1", "assistant"],
        ["sp-2", "user"],
        ["sa-2", "assistant"],
      ]);
      expect(transcript.traces.map((trace) => trace.id)).toEqual(["st-0", "st-1", "st-2"]);
    });
  });

  it("keeps the state of a session's own input", async () => {
    await repo.ensureRomeSession({ id: "fork-1", name: "Fork", type: "subagent" } as never);
    await repo.addMessage("fp-1", "fork-1", "user", text("try again"), "fork-turn-1");
    await testDb.db
      .update(romeAgentMessages)
      .set({ inputState: "queued" })
      .where(sql`${romeAgentMessages.id} = 'fp-1'`);

    const transcript = await reads.sessionTranscript("fork-1");

    expect(transcript.lines.map((line) => [line.id, line.inputState])).toEqual([
      ["fp-1", "queued"],
    ]);
  });

  describe("search", () => {
    it("finds one line per dashboard chat, the most recent match, with a snippet", async () => {
      const one = dashboardChat("chat-1", "One");
      const two = dashboardChat("chat-2", "Two");
      const asked = fixture.say({
        id: "m-1",
        chat: one,
        from: "guardian",
        text: "the launch plan draft",
        at: new Date(1_000_000),
      });
      links.prompt(asked, "chat-1", "t1");
      fixture.say({
        id: "m-2",
        chat: one,
        from: "agent:main",
        agent: "main",
        text: "Launch plan is ready",
        at: new Date(1_001_000),
      });
      fixture.say({ id: "m-3", chat: two, from: "guardian", text: "nothing here", at: new Date() });

      const hits = await reads.search("LAUNCH plan", 10);

      expect(hits.map((hit) => [hit.chatId, hit.messageId, hit.role, hit.snippet])).toEqual([
        ["chat-1", "m-2", "assistant", "Launch plan is ready"],
      ]);
    });

    it("finds a line as each speaker's transcript draws it, under its first turn link", async () => {
      const chat = fixture.chat("webchat", "chat-4", "group", "Four");
      fixture.speaker({ id: "speaker-a", chat, accountId: "guardian", createdAt: new Date(0) });
      fixture.speaker({ id: "speaker-b", chat, accountId: "agent:b", createdAt: new Date(0) });
      const asked = fixture.say({
        id: "m-1",
        chat,
        from: "guardian",
        text: "plan beta",
        at: new Date(1_000_000),
      });
      links.prompt(asked, "speaker-a", "turn-a");
      links.seen([asked], "speaker-b", "turn-b");

      const hits = await reads.search("beta", 10);

      expect(hits.map((hit) => [hit.chatId, hit.role]).sort()).toEqual([
        ["speaker-a", "user"],
        ["speaker-b", "user"],
      ]);
      expect((await reads.chatTranscript("speaker-b"))?.lines.map((l) => l.role)).toEqual(["user"]);
    });

    it("finds a line only for a speaker whose transcript draws it", async () => {
      const chat = fixture.chat("webchat", "chat-3", "group", "Three");
      fixture.speaker({ id: "open", chat, accountId: "guardian", createdAt: new Date(0) });
      fixture.speaker({
        id: "topic",
        chat,
        accountId: "guardian",
        threadId: "topic-1",
        createdAt: new Date(0),
      });
      fixture.speaker({
        id: "late",
        chat,
        accountId: "agent:late",
        createdAt: new Date(2_000_000),
      });
      fixture.say({
        id: "m-1",
        chat,
        from: "guardian",
        text: "plan alpha",
        at: new Date(1_000_000),
      });

      const hits = await reads.search("alpha", 10);

      expect(hits.map((hit) => hit.chatId)).toEqual(["open"]);
      expect((await reads.chatTranscript("open"))?.lines.map((l) => l.id)).toEqual(["m-1"]);
    });
  });

  describe("search by kind", () => {
    /** A dashboard chat named `name`, a task chat when `task`, with lines said
     *  at each of `seconds`, each reading `text`. */
    function chatWith(id: string, name: string, task: boolean, lines: [string, number][]) {
      const chat = fixture.chat("webchat", id, "dm", name);
      fixture.speaker({
        id,
        chat,
        accountId: "guardian",
        name,
        triggerKind: task ? "concierge" : null,
        createdAt: new Date(0),
        activityAt: new Date(Math.max(0, ...lines.map(([, at]) => at)) * 1000),
      });
      for (const [index, [said, at]] of lines.entries()) {
        fixture.say({
          id: `${id}-${index}`,
          chat,
          from: "agent:main",
          agent: "main",
          text: said,
          at: new Date(at * 1000),
        });
      }
      return chat;
    }

    it("gives task chats and the other chats their own limit, so tasks never crowd chats out", async () => {
      chatWith("topic", "Trip", false, [["ferry times", 100]]);
      chatWith("task-1", "Book", true, [["ferry booked", 300]]);
      chatWith("task-2", "Check", true, [["ferry checked", 200]]);
      chatWith("task-3", "Old", true, [["ferry old", 150]]);

      const hits = await reads.search("ferry", 2);

      expect(hits.map((hit) => hit.chatId)).toEqual(["task-1", "task-2", "topic"]);
      expect(hits.every((hit) => hit.matched === "line")).toBe(true);
    });

    it("finds a chat however many newer lines match in another", async () => {
      chatWith(
        "main",
        "Main chat",
        false,
        Array.from(
          { length: 500 },
          (_, index) => ["ferry again", 1_000 + index] as [string, number],
        ),
      );
      chatWith("topic", "Trip", false, [["the ferry to the island", 10]]);

      const hits = await reads.search("ferry", 20);

      expect(hits.map((hit) => [hit.chatId, hit.messageId])).toEqual([
        ["main", "main-499"],
        ["topic", "topic-0"],
      ]);
    });

    it("adds the chats only their names match, each with its latest line from Rome", async () => {
      const chat = chatWith("named", "Ferry plans", true, [
        ["first draft", 100],
        ["Booked the 9am crossing", 200],
      ]);
      fixture.say({
        id: "named-asked",
        chat,
        from: "guardian",
        text: "thanks",
        at: new Date(300_000),
      });
      chatWith("said", "Trip", false, [["ferry times", 100]]);
      chatWith("both", "Ferry notes", false, [["ferry notes kept", 50]]);
      chatWith("other", "Weather", false, [["sunny", 100]]);

      expect((await reads.search("ferry", 20)).map((hit) => hit.chatId)).toEqual(["said", "both"]);

      const hits = await reads.search("ferry", 20, undefined, undefined, 10);

      expect(hits.map((hit) => [hit.chatId, hit.messageId, hit.matched, hit.snippet])).toEqual([
        ["said", "said-0", "line", "ferry times"],
        ["both", "both-0", "line", "ferry notes kept"],
        ["named", "named-1", "name", "Booked the 9am crossing"],
      ]);
    });

    it("leaves out the chats of an app no longer installed, by line and by name", async () => {
      chatWith("kept", "Ferry kept", false, [["ferry kept", 100]]);
      chatWith("gone", "Ferry gone", false, [["ferry gone", 200]]);
      chatWith("gone-named", "Ferry named", false, [["hello", 300]]);
      await testDb.db.run(sql`UPDATE rome_sessions SET app_id = 'old-app' WHERE id LIKE 'gone%'`);

      const hits = await reads.search("ferry", 20, undefined, [], 10);

      expect(hits.map((hit) => hit.chatId)).toEqual(["kept"]);
    });

    it("limits the chats only their names match by kind, latest activity first", async () => {
      chatWith("task-1", "Ferry one", true, [["one", 100]]);
      chatWith("task-2", "Ferry two", true, [["two", 300]]);
      chatWith("topic", "Ferry topic", false, [["topic", 200]]);

      const hits = await reads.search("ferry", 20, undefined, undefined, 1);

      expect(hits.map((hit) => hit.chatId)).toEqual(["task-2", "topic"]);
    });
  });

  describe("chatsSessionAwaitingGuardian", () => {
    const card = [{ type: "pending_interaction", interaction: { kind: "question" } }];

    async function awaiting(sessionId: string): Promise<boolean | undefined> {
      const [row] = await testDb.db
        .select({ awaiting: chatsSessionAwaitingGuardian })
        .from(romeSessions)
        .where(sql`${romeSessions.id} = ${sessionId}`);
      return row?.awaiting;
    }

    /** A line from Rome in `chat`, with `parts`. */
    function fromRome(chat: ChatRef, id: string, at: number, parts?: unknown[]) {
      return fixture.say({
        id,
        chat,
        from: "agent:main",
        agent: "main",
        at: new Date(at * 1000),
        ...(parts ? { parts } : {}),
      });
    }

    it("waits while a card Rome posted after the guardian's last prompt is open", async () => {
      const chat = dashboardChat("chat-1");
      links.prompt(
        fixture.say({ id: "q", chat, from: "guardian", at: new Date(1_000) }),
        "chat-1",
        "t1",
      );
      fromRome(chat, "card", 2, card);

      expect(await awaiting("chat-1")).toBe(true);
    });

    it("stops waiting once the guardian's answer prompts a turn", async () => {
      const chat = dashboardChat("chat-1");
      fromRome(chat, "card", 1, card);
      links.prompt(
        fixture.say({ id: "answer", chat, from: "guardian", at: new Date(2_000) }),
        "chat-1",
        "t2",
      );
      fromRome(chat, "thanks", 3);

      expect(await awaiting("chat-1")).toBe(false);
    });

    // Concierge answers for the guardian with a line of its own, which
    // prompts the task's turn as the guardian's answer would.
    it("stops waiting once an answer Concierge relays prompts a turn", async () => {
      const chat = dashboardChat("chat-1");
      fromRome(chat, "card", 1, card);
      links.prompt(
        fixture.say({
          id: "relayed",
          chat,
          from: "agent:concierge",
          agent: "concierge",
          at: new Date(2_000),
        }),
        "chat-1",
        "t2",
      );
      fromRome(chat, "answer", 3);

      expect(await awaiting("chat-1")).toBe(false);
    });

    it("does not wait on a line Rome posted without a card", async () => {
      const chat = dashboardChat("chat-1");
      fromRome(chat, "plain", 1);
      fixture.say({ id: "text", chat, from: "agent:main", agent: "main", at: new Date(2_000) });

      expect(await awaiting("chat-1")).toBe(false);
    });

    // A cutoff found again for each of Rome's lines walks the place once per
    // line, which took seconds on a few thousand turns.
    it("finds the last prompt once per session, not once per line from Rome", () => {
      const query = testDb.db
        .select({ awaiting: chatsSessionAwaitingGuardian })
        .from(romeSessions)
        .toSQL();
      const client = (
        testDb.db as unknown as {
          $client: { prepare(text: string): { all(...values: unknown[]): unknown[] } };
        }
      ).$client;
      const plan = client.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params) as {
        id: number;
        parent: number;
        detail: string;
      }[];
      const cutoff = plan.find((row) => row.detail === "CO-ROUTINE last");
      const promptProbe = plan.find((row) => row.detail.startsWith("SEARCH ul EXISTS"));

      expect(cutoff).toBeDefined();
      expect(promptProbe?.parent).toBe(cutoff?.id);
    });

    it("waits while an approval in the chat is pending", async () => {
      dashboardChat("chat-1");
      await testDb.db.insert(approvals).values({
        id: "approval-1",
        type: "action_execution",
        status: "pending",
        executionState: "idle",
        requestedBy: "main",
        description: "approve",
        payload: { channelContext: { threadId: "chat-1" } },
        createdAt: new Date(0),
      });

      expect(await awaiting("chat-1")).toBe(true);
    });
  });

  describe("awaitingGuardianSince and ownerSpokeAt", () => {
    const card = [{ type: "pending_interaction", interaction: { kind: "question" } }];

    it("tells when the newest open card or pending approval began, and when the owner last spoke", async () => {
      const chat = dashboardChat("chat-1");
      dashboardChat("quiet");
      links.prompt(
        fixture.say({ id: "q", chat, from: "guardian", at: new Date(10_000) }),
        "chat-1",
        "t1",
      );
      // An app speaking for the guardian is not the owner speaking.
      fixture.say({
        id: "app",
        chat,
        from: "automated::1::app:inbox",
        at: new Date(15_000),
      });
      fixture.say({
        id: "c1",
        chat,
        from: "agent:main",
        agent: "main",
        at: new Date(20_000),
        parts: card,
      });
      fixture.say({
        id: "c2",
        chat,
        from: "agent:main",
        agent: "main",
        at: new Date(30_000),
        parts: card,
      });

      expect(await repo.awaitingGuardianSince(["chat-1", "quiet", "missing"])).toEqual(
        new Map([["chat-1", 30_000]]),
      );
      expect(await repo.ownerSpokeAt("chat-1")).toBe(10_000);
      expect(await repo.ownerSpokeAt("quiet")).toBeNull();

      // A newer pending approval is the newest wait.
      await testDb.db.insert(approvals).values({
        id: "approval-1",
        type: "action_execution",
        status: "pending",
        executionState: "idle",
        requestedBy: "main",
        description: "approve",
        payload: { channelContext: { threadId: "chat-1" } },
        createdAt: new Date(40_000),
      });
      expect(await repo.awaitingGuardianSince(["chat-1"])).toEqual(new Map([["chat-1", 40_000]]));
    });

    it("says a task chat waits on no one once its task ended, though its card was never answered", async () => {
      const chat = dashboardChat("task-chat");
      fixture.say({
        id: "ask",
        chat,
        from: "agent:main",
        agent: "main",
        at: new Date(20_000),
        parts: card,
      });
      await testDb.db.insert(taskChats).values({
        sessionId: "task-chat",
        updatedAt: new Date(10_000),
      });
      expect(await repo.awaitingGuardianOf(["task-chat"])).toEqual(new Set(["task-chat"]));
      expect(await repo.awaitingGuardianSince(["task-chat"])).toEqual(
        new Map([["task-chat", 20_000]]),
      );

      // The guardian stops it: its card closes, and the chat waits on no one.
      await testDb.db
        .update(taskChats)
        .set({ stoppedAt: new Date(30_000), endedAt: new Date(30_000) })
        .where(sql`${taskChats.sessionId} = 'task-chat'`);
      expect(await repo.awaitingGuardianOf(["task-chat"])).toEqual(new Set());
      expect(await repo.awaitingGuardianSince(["task-chat"])).toEqual(new Map());
      const [row] = await testDb.db
        .select({ awaiting: chatsSessionAwaitingGuardian })
        .from(romeSessions)
        .where(sql`${romeSessions.id} = 'task-chat'`);
      expect(row?.awaiting).toBe(false);
    });

    it("lists every open card and pending approval of a chat, oldest first, with how each card renders", async () => {
      const chat = dashboardChat("chat-1");
      const question = (toolUseId: string) => [
        {
          type: "pending_interaction",
          toolUseId,
          render: { builtin: true, componentId: "question-card", props: { questions: [] } },
        },
      ];
      fixture.say({
        id: "c1",
        chat,
        from: "agent:main",
        agent: "main",
        at: new Date(20_000),
        parts: question("tu-1"),
      });
      fixture.say({
        id: "c2",
        chat,
        from: "agent:main",
        agent: "main",
        at: new Date(30_000),
        parts: question("tu-2"),
      });
      await testDb.db.insert(approvals).values({
        id: "approval-1",
        type: "action_execution",
        status: "pending",
        executionState: "idle",
        requestedBy: "main",
        description: "approve",
        payload: { channelContext: { threadId: "chat-1" } },
        createdAt: new Date(25_000),
      });
      const render = { builtin: true, componentId: "question-card", props: { questions: [] } };
      expect((await repo.openWaitsOf(["chat-1"])).get("chat-1")).toEqual([
        { kind: "card", id: "tu-1", messageId: "c1", render, since: 20_000 },
        { kind: "approval", id: "approval-1", since: 25_000 },
        { kind: "card", id: "tu-2", messageId: "c2", render, since: 30_000 },
      ]);
    });

    it("reads every card a chat asked with the answer each got, and every approval, settled ones too", async () => {
      const chat = dashboardChat("chat-1");
      const render = { builtin: true, componentId: "question-card", props: { questions: [] } };
      const question = (toolUseId: string) => [{ type: "pending_interaction", toolUseId, render }];
      fixture.say({
        id: "c1",
        chat,
        from: "agent:main",
        agent: "main",
        at: new Date(20_000),
        parts: question("tu-1"),
      });
      fixture.say({
        id: "r1",
        chat,
        from: "guardian",
        at: new Date(25_000),
        parts: [{ type: "interaction_result", toolUseId: "tu-1", output: { dismissed: true } }],
      });
      fixture.say({
        id: "c2",
        chat,
        from: "agent:main",
        agent: "main",
        at: new Date(30_000),
        parts: question("tu-2"),
      });
      await testDb.db.insert(approvals).values({
        id: "approval-1",
        type: "action_execution",
        status: "rejected",
        executionState: "idle",
        requestedBy: "main",
        description: "approve",
        resolvedBy: "guardian",
        payload: { channelContext: { threadId: "chat-1" } },
        createdAt: new Date(22_000),
      });
      const cards = (await repo.taskCardsOf(["chat-1"])).get("chat-1");
      expect(cards?.questions).toEqual([
        { id: "tu-1", messageId: "c1", render, since: 20_000, output: { dismissed: true } },
        { id: "tu-2", messageId: "c2", render, since: 30_000 },
      ]);
      expect(cards?.approvals).toMatchObject([
        { id: "approval-1", status: "rejected", resolvedBy: "guardian", since: 22_000 },
      ]);
    });

    it("reads the pending approvals once for every chat asked, with the same answer per chat", async () => {
      const chat = dashboardChat("chat-1");
      dashboardChat("chat-2");
      dashboardChat("chat-3");
      fixture.say({
        id: "c1",
        chat,
        from: "agent:main",
        agent: "main",
        at: new Date(50_000),
        parts: card,
      });
      const approval = (id: string, threadId: string, status: "pending" | "approved", at: number) =>
        testDb.db.insert(approvals).values({
          id,
          type: "action_execution",
          status,
          executionState: "idle",
          requestedBy: "main",
          description: "approve",
          payload: { channelContext: { threadId } },
          createdAt: new Date(at),
        });
      // chat-1: its card is newer than its pending approval.
      await approval("a1", "chat-1", "pending", 20_000);
      // chat-2: only approvals; a resolved one never waits, however new.
      await approval("a2", "chat-2", "pending", 30_000);
      await approval("a3", "chat-2", "pending", 35_000);
      await approval("a4", "chat-2", "approved", 90_000);
      // chat-3: only a resolved approval. other: pending, but not asked for.
      await approval("a5", "chat-3", "approved", 60_000);
      await approval("a6", "other", "pending", 70_000);

      const all = await repo.awaitingGuardianSince(["chat-1", "chat-2", "chat-3"]);
      expect(all).toEqual(
        new Map([
          ["chat-1", 50_000],
          ["chat-2", 35_000],
        ]),
      );
      // Asking for one chat at a time gives each the same answer.
      for (const id of ["chat-1", "chat-2", "chat-3"]) {
        expect((await repo.awaitingGuardianSince([id])).get(id)).toBe(all.get(id));
      }
    });
  });

  describe("unreadCount", () => {
    it("counts lines from Rome after the read mark, up to the cap", async () => {
      const chat = dashboardChat("chat-1");
      await testDb.db
        .update(romeSessions)
        .set({ lastSeenActivityAt: new Date(1_000_000) })
        .where(sql`${romeSessions.id} = 'chat-1'`);
      for (const [id, fromRome, at] of [
        ["old", true, 900],
        ["mine", false, 2_000],
        ["new-1", true, 2_001],
        ["new-2", true, 2_002],
      ] as const) {
        fixture.say({
          id,
          chat,
          from: fromRome ? "agent:main" : "guardian",
          agent: fromRome ? "main" : null,
          at: new Date(at * 1000),
        });
      }

      expect(await reads.unreadCount("chat-1", 10)).toBe(2);
      expect(await reads.unreadCount("chat-1", 1)).toBe(1);
    });

    it("counts only replies, and names the oldest", async () => {
      const chat = dashboardChat("chat-1");
      await testDb.db
        .update(romeSessions)
        .set({ lastSeenActivityAt: new Date(1_000_000) })
        .where(sql`${romeSessions.id} = 'chat-1'`);
      const lines: [string, unknown[]][] = [
        ["error", [{ type: "error", error: "The model failed" }]],
        [
          "outage",
          [
            {
              type: "provider_outage",
              outageId: "o1",
              provider: "openai",
              reason: "down",
              chatIds: ["chat-1"],
            },
          ],
        ],
        ["call", [{ type: "voice_call", seconds: 125 }]],
        [
          "status",
          [{ type: "status_line", text: { en: "Paused", "zh-CN": "已暂停", "zh-TW": "已暫停" } }],
        ],
        ["blank", [{ type: "text", content: "  " }]],
        ["words", [{ type: "text", content: "Booked." }]],
        ["card", [{ type: "task_chat", chatId: "t1", title: "Flights" }]],
      ];
      lines.forEach(([id, parts], index) =>
        fixture.say({
          id,
          chat,
          from: "agent:main",
          agent: "main",
          parts,
          at: new Date((2_001 + index) * 1000),
        }),
      );

      expect(await reads.unread("chat-1", 10)).toEqual({ count: 2, firstId: "words" });
      expect(await reads.unreadCount("chat-1", 1)).toBe(1);
    });

    it("counts no prompt an agent posted nor a part no client can draw, and a card whether or not it was settled since", async () => {
      const chat = dashboardChat("chat-1");
      await testDb.db
        .update(romeSessions)
        .set({ lastSeenActivityAt: new Date(1_000_000) })
        .where(sql`${romeSessions.id} = 'chat-1'`);
      const say = (id: string, parts: unknown[], second: number) =>
        fixture.say({
          id,
          chat,
          from: "agent:concierge",
          agent: "concierge",
          parts,
          at: new Date(second * 1000),
        });
      links.prompt(
        say("asked", [{ type: "text", content: "Check flights." }], 2_001),
        "chat-1",
        "t1",
      );
      const card = (approvalId: string, status: string) => ({
        type: "approval_card",
        approvalId,
        actionName: "Send email",
        preview: { title: "Email" },
        status,
      });
      // An app stored this card without the fields a client needs to draw it.
      say("malformed", [{ type: "approval_card", approvalId: "a0", status: "pending" }], 2_002);
      say("unworded", [{ type: "text", text: "Booked." }], 2_003);
      say("settled", [card("a1", "executed")], 2_004);
      say("pending", [card("a2", "pending")], 2_005);

      expect(await reads.unread("chat-1", 10)).toEqual({ count: 2, firstId: "settled" });
      expect(await reads.unread("chat-1", 1)).toEqual({ count: 1, firstId: "settled" });
      expect(await reads.unread("chat-1", 0)).toEqual({ count: 0, firstId: null });
    });

    it("finds a reply behind more notices than one read takes", async () => {
      const chat = dashboardChat("chat-1");
      await testDb.db
        .update(romeSessions)
        .set({ lastSeenActivityAt: new Date(1_000_000) })
        .where(sql`${romeSessions.id} = 'chat-1'`);
      for (let index = 0; index < 1_001; index++)
        fixture.say({
          id: `error-${index}`,
          chat,
          from: "agent:main",
          agent: "main",
          parts: [{ type: "error", error: "The model failed" }],
          at: new Date(2_001 * 1000),
        });
      fixture.say({
        id: "words",
        chat,
        from: "agent:main",
        agent: "main",
        text: "Done.",
        at: new Date(2_002 * 1000),
      });

      expect(await reads.unread("chat-1", 10)).toEqual({ count: 1, firstId: "words" });
    });

    it("counts every copy of a line from Rome each of Rome's accounts holds", async () => {
      const chat = fixture.chat("telegram", "-42", "group");
      fixture.speaker({
        id: "sales",
        chat,
        accountId: "bot-sales",
        lastSeenActivityAt: new Date(1_000_000),
      });
      const said = (id: string, seconds: number) =>
        fixture.say({
          id,
          chat,
          from: "bot-sales",
          agent: "main",
          text: `reply ${seconds}`,
          at: new Date(seconds * 1000),
        });
      said("bot-sales:5", 2_000);
      said("bot-support:9", 2_000);
      said("bot-sales:6", 2_001);

      expect(await reads.unreadCount("sales", 10)).toBe(3);
      expect(await reads.unreadCount("sales", 1)).toBe(1);
    });
  });

  // Without statistics SQLite picks a join order by guesswork, and for these
  // two reads it guesses an order that visits every row in the database for
  // each row it wants: minutes for a long chat, seconds for a search.
  describe("query plans", () => {
    type Statement = { all(...values: unknown[]): unknown[] };
    type Client = { prepare(sql: string): Statement };

    /** The query plan of each statement `read` runs whose SQL holds `marker`. */
    async function plansOf(marker: string, read: () => Promise<unknown>): Promise<string[]> {
      const client = (testDb.db as unknown as { $client: Client }).$client;
      const prepare = client.prepare.bind(client);
      const ran: { sql: string; values: unknown[] }[] = [];
      client.prepare = (text: string) => {
        const statement = prepare(text);
        const all = statement.all.bind(statement);
        statement.all = (...values: unknown[]) => {
          if (text.includes(marker)) ran.push({ sql: text, values });
          return all(...values);
        };
        return statement;
      };
      try {
        await read();
      } finally {
        client.prepare = prepare;
      }
      return ran.map(({ sql: text, values }) =>
        (prepare(`EXPLAIN QUERY PLAN ${text}`).all(...values) as { detail: string }[])
          .map((row) => row.detail)
          .join("\n"),
      );
    }

    it("finds a transcript's traces by turn, not by walking every trace", async () => {
      const chat = dashboardChat("chat-1");
      await dashboardTurn(chat, "chat-1", 0, 1_000);

      const [plan] = await plansOf("role = 'trace'", () => reads.chatTranscript("chat-1"));

      expect(plan?.split("\n")[0]).toContain("SCAN json_each");
      expect(plan).toContain("idx_rome_agent_messages_turn_id");
    });

    it("searches in one pass over the lines, not through each chat's index", async () => {
      const chat = dashboardChat("chat-1");
      await dashboardTurn(chat, "chat-1", 0, 1_000);

      const [plan] = await plansOf("LIKE", () => reads.search("answer", 10));

      // The ranking reads the lines first; the steps before it only wrap it.
      const steps = plan?.split("\n").filter((step) => /^(SCAN|SEARCH) /.test(step));
      expect(steps?.[0]).toBe("SCAN chat_messages");
      expect(plan).not.toContain("idx_chat_messages_page");
    });
  });
});
