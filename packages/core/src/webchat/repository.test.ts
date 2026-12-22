import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { eq, sql } from "drizzle-orm";
import { createTestDb, testChatsWiring, type TestDb } from "../test/helpers.js";
import { ApprovalsRepository } from "../apps/repositories/approvals.js";
import { ChatSettingsRepository } from "../chat-settings/repository.js";
import type { DrizzleDb } from "../db/index.js";
import { sessionTraceCutoff } from "./trace-retention.js";
import { romeAgentMessages, romeSessions, romeAgentTraceBlocks } from "../db/schema.js";
import {
  INTERRUPTED_TURN_ERROR,
  WebChatRepository,
  channelChatId,
  sessionAwaitingGuardian,
  sessionLastTurnFailed,
  validateTurnRecapAudioUrl,
} from "./repository.js";
import { ChatsWebChatRepository } from "./chats-webchat-repository.js";

// Records which statement entry points (`select`, `insert`, `update`, `delete`,
// `transaction`) a repository reaches for on the connection itself, so a test
// can assert a write goes through one transaction rather than as separate
// autocommit statements.
function trackStatements(db: DrizzleDb): { db: DrizzleDb; statements: string[] } {
  const statements: string[] = [];
  const tracked = new Proxy(db as object, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      if (
        prop === "select" ||
        prop === "insert" ||
        prop === "update" ||
        prop === "delete" ||
        prop === "transaction"
      ) {
        statements.push(prop);
      }
      return value.bind(target);
    },
  }) as DrizzleDb;
  return { db: tracked, statements };
}

describe("WebChatRepository", () => {
  let testDb: TestDb;
  let repo: WebChatRepository;

  beforeEach(() => {
    testDb = createTestDb();
    repo = new ChatsWebChatRepository(testDb.db);
  });

  afterEach(() => {
    rs.useRealTimers();
    testDb.close();
  });

  it("renames chats saved under an agent's old name, and leaves the rest", async () => {
    await repo.createSession("old", "Old", undefined, undefined, null, undefined, "coding");
    await repo.createSession("main", "Main");

    expect(repo.deprecatedRenameAgents({ coding: "coding:coding" })).toBe(1);
    expect(repo.deprecatedRenameAgents({ coding: "coding:coding" })).toBe(0);
    expect((await repo.getSession("old"))?.agentName).toBe("coding:coding");
    expect((await repo.getSession("main"))?.agentName).toBeNull();
  });

  it("writes a topic chat's working folders only while they are still the list read", async () => {
    await repo.createSession("topic", "Topic");
    const site = { kind: "project" as const, path: "site" };
    const notes = { kind: "project" as const, path: "notes" };
    // Read empty, still empty: written.
    expect(await repo.setWorkingFolders("topic", [site], [])).toBe(true);
    const read = (await repo.getSession("topic"))?.workingFolders ?? [];
    expect(read).toEqual([site]);
    // Someone else adds a folder after this read.
    expect(await repo.setWorkingFolders("topic", [site, notes])).toBe(true);
    // A save made against the earlier read writes nothing.
    expect(await repo.setWorkingFolders("topic", [], read)).toBe(false);
    expect((await repo.getSession("topic"))?.workingFolders).toEqual([site, notes]);
    // Against the list as it is now, it goes through.
    const now = (await repo.getSession("topic"))?.workingFolders ?? [];
    expect(await repo.setWorkingFolders("topic", [], now)).toBe(true);
    expect((await repo.getSession("topic"))?.workingFolders).toBeNull();
  });

  it("writes a chat's folders and instructions together, only while they are still the ones read", async () => {
    await repo.createSession("main", "Main");
    const none = { notes: "", decisions: [] };
    const first = { notes: "Discuss first.", decisions: [] };
    const site = { kind: "project" as const, path: "site" };
    expect(
      await repo.setChatSettings(
        "main",
        { workingFolders: [site], instructions: first },
        { workingFolders: [], instructions: none },
      ),
    ).toBe(true);
    expect(await repo.getSession("main")).toMatchObject({
      workingFolders: [site],
      chatInstructions: first,
    });
    // Notes changed meanwhile: the folders are not written either.
    expect(
      await repo.setChatSettings(
        "main",
        { workingFolders: [], instructions: none },
        { workingFolders: [site], instructions: none },
      ),
    ).toBe(false);
    expect((await repo.getSession("main"))?.workingFolders).toEqual([site]);
    // Against what is stored now, it goes through, and none is stored as null.
    expect(
      await repo.setChatSettings(
        "main",
        { workingFolders: [], instructions: none },
        { workingFolders: [site], instructions: first },
      ),
    ).toBe(true);
    expect(await repo.getSession("main")).toMatchObject({
      workingFolders: null,
      chatInstructions: null,
    });
  });

  it("lists a turn's messages in the order they were stored, even inside one second", async () => {
    await repo.createSession("chat-1", "Chat");
    // Ids that sort against the insertion order, so only the order of storing can win.
    for (const id of ["z-first", "a-second", "m-third"]) {
      await repo.addSentMessage(id, "chat-1", [{ type: "text", content: id }], "turn-1");
    }
    const rows = await repo.getTurnChatMessages("chat-1", "turn-1");
    expect(rows.map((row) => row.id)).toEqual(["z-first", "a-second", "m-third"]);
  });

  it("never selects block content when all requested traces are archived", async () => {
    await repo.createSession("old-only", "Old only");
    await repo.appendTraceBlocks({
      messageId: "old-only-trace",
      sessionId: "old-only",
      turnId: "turn",
      startSeq: 0,
      blocks: [{ type: "thinking", content: "Heavy payload" }],
    });
    await testDb.db.update(romeAgentMessages).set({ createdAt: new Date("2026-10-16T12:00:00Z") });
    const select = testDb.db.select.bind(testDb.db);
    const spy = rs.spyOn(testDb.db, "select").mockImplementation(((
      fields?: Record<string, unknown>,
    ) => {
      expect(fields?.content).not.toBe(romeAgentTraceBlocks.content);
      return fields ? select(fields as never) : select();
    }) as typeof testDb.db.select);
    const options = { sessionActivityCutoff: sessionTraceCutoff(new Date("2026-10-24T12:00:00Z")) };
    try {
      expect((await repo.getTraceContents("old-only", options))[0]?.traceArchived).toBe(true);
      expect(
        (await repo.getMessageContentForDisplay("old-only-trace", options))?.traceArchived,
      ).toBe(true);
      expect((await repo.getTraceContentByTurn("old-only", "turn", options))?.traceArchived).toBe(
        true,
      );
      expect(
        await repo.getTraceContentsByTurns([{ sessionId: "old-only", turnId: "turn" }], options),
      ).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    ["2026-10-18T12:00:00Z", false],
    ["2026-10-16T12:00:00Z", true],
    ["2026-10-17T12:00:00Z", true],
    ["2026-10-17T12:00:01Z", false],
  ] as const)("uses the session's last message at %s (archived: %s) for every trace", async (lastMessageAt, archived) => {
    rs.useFakeTimers({ toFake: ["Date"] });
    rs.setSystemTime(new Date("2026-09-24T12:00:00Z"));
    await repo.createSession("retention", "Retention");
    const sessionActivityCutoff = sessionTraceCutoff(new Date("2026-10-24T12:00:00Z"));
    const options = { sessionActivityCutoff };
    const blocks = [
      { type: "thinking", content: "private steps" },
      { type: "result", content: "Reply" },
    ];
    await repo.appendTraceBlocks({
      messageId: "old",
      sessionId: "retention",
      turnId: "old",
      startSeq: 0,
      blocks,
    });
    await repo.addMessage("legacy", "retention", "trace", JSON.stringify(blocks), "legacy");
    await repo.addMessage("prompt", "retention", "user", "Keep my question", "old");
    await repo.addMessage(
      "reply",
      "retention",
      "assistant",
      JSON.stringify([{ type: "text", content: "Reply" }]),
      "old",
    );
    rs.setSystemTime(new Date(lastMessageAt));
    await repo.addMessage("latest", "retention", "user", "More please", "latest");
    rs.useRealTimers();

    const activityQuery = rs.spyOn(repo, "getTraceArchivedSessionIds");
    const traces = await repo.getTraceContents("retention", options);
    expect(activityQuery).toHaveBeenCalledTimes(1);
    expect(activityQuery).toHaveBeenCalledWith(["retention"], sessionActivityCutoff);
    activityQuery.mockRestore();
    for (const id of ["old", "legacy"]) {
      const expected = archived
        ? { id, content: "[]", traceArchived: true }
        : { id, content: JSON.stringify(blocks) };
      expect(traces.find((row) => row.id === id)).toEqual(expected);
      expect(await repo.getMessageContentForDisplay(id, options)).toEqual(expected);
      expect(await repo.getTraceContentByTurn("retention", id, options)).toEqual(expected);
      expect(await repo.getMessageContent(id)).toBe(JSON.stringify(blocks));
    }
    const children = await repo.getTraceContentsByTurns(
      ["old", "legacy"].map((turnId) => ({ sessionId: "retention", turnId })),
      options,
    );
    expect(children.map((row) => row.id).sort()).toEqual(archived ? [] : ["legacy", "old"]);
    // Only steps are archived: the chat's own messages read in full.
    const said = await repo.getMessages("retention");
    expect(said.find((row) => row.id === "prompt")?.content).toContain("Keep my question");
    expect(said.find((row) => row.id === "reply")?.content).toContain("Reply");
    if (archived) {
      await testDb.db.delete(romeAgentTraceBlocks).where(eq(romeAgentTraceBlocks.messageId, "old"));
      expect(await repo.getTraceContents("retention", options)).toEqual(traces);
    }
  });

  it.each([
    "user",
    "assistant",
    "trace",
    "notification",
  ])("counts a recent %s message as activity and restores all old steps", async (role) => {
    rs.useFakeTimers({ toFake: ["Date"] });
    rs.setSystemTime(new Date("2026-09-24T12:00:00Z"));
    await repo.createSession("idle", "Idle");
    await repo.appendTraceBlocks({
      messageId: "idle-trace",
      sessionId: "idle",
      turnId: "old-turn",
      startSeq: 0,
      blocks: [{ type: "thinking", content: "old steps" }],
    });
    rs.useRealTimers();
    const options = { sessionActivityCutoff: sessionTraceCutoff(new Date("2026-10-24T12:00:00Z")) };
    expect((await repo.getTraceContents("idle", options))[0]?.traceArchived).toBe(true);
    rs.useFakeTimers({ toFake: ["Date"] });
    rs.setSystemTime(new Date("2026-10-18T12:00:00Z"));
    await repo.addMessage("new-message", "idle", role, "[]", "new-turn");
    rs.useRealTimers();
    expect(await repo.getTraceArchivedSessionIds(["idle"], options.sessionActivityCutoff)).toEqual(
      [],
    );
    expect((await repo.getTraceContentByTurn("idle", "old-turn", options))?.content).toContain(
      "old steps",
    );
  });

  it("ignores session metadata and unknown message roles, and batches idle-session selection", async () => {
    rs.useFakeTimers({ toFake: ["Date"] });
    rs.setSystemTime(new Date("2026-09-24T12:00:00Z"));
    await repo.createSession("idle", "Idle");
    await repo.createSession("active", "Active");
    await repo.createSession("empty", "Empty");
    for (const id of ["idle", "active"]) {
      await repo.addMessage(
        `${id}-trace`,
        id,
        "trace",
        JSON.stringify([{ type: "thinking", content: id }]),
        "old-turn",
      );
    }
    rs.setSystemTime(new Date("2026-10-18T12:00:00Z"));
    await repo.addMessage("active-reply", "active", "assistant", "Reply");
    await repo.addMessage("metadata", "idle", "system", "Metadata");
    rs.useRealTimers();
    await repo.updateSessionName("idle", "Renamed");
    await repo.markSessionRead("idle");
    await testDb.db.update(romeSessions).set({
      activityAt: new Date("2026-10-24T12:00:00Z"),
      pinnedAt: new Date("2026-10-24T12:00:00Z"),
    });
    const cutoff = sessionTraceCutoff(new Date("2026-10-24T12:00:00Z"));
    expect(await repo.getTraceArchivedSessionIds(["idle", "active", "empty"], cutoff)).toEqual([
      "idle",
    ]);
    expect(await repo.getTraceArchivedSessionIds([], cutoff)).toEqual([]);
    const activityQuery = rs.spyOn(repo, "getTraceArchivedSessionIds");
    const children = await repo.getTraceContentsByTurns(
      ["idle", "active", "active"].map((sessionId) => ({ sessionId, turnId: "old-turn" })),
      { sessionActivityCutoff: cutoff },
    );
    expect(activityQuery).toHaveBeenCalledTimes(1);
    expect(children.map((row) => row.sessionId)).toEqual(["active"]);
    activityQuery.mockRestore();
  });

  it.each([
    ["2026-10-23T12:00:00Z", false],
    ["2026-10-16T12:00:00Z", true],
    ["2026-10-17T12:00:00Z", true],
    ["2026-10-17T12:00:01Z", false],
  ] as const)("inherits ancestor activity at %s in a nested idle tree (archived: %s)", async (lastMessageAt, archived) => {
    rs.useFakeTimers({ toFake: ["Date"] });
    rs.setSystemTime(new Date("2026-09-24T12:00:00Z"));
    await repo.createSession("root", "Root");
    await repo.createSession("unrelated", "Unrelated");
    for (const [id, parentSessionId] of [
      ["child", "root"],
      ["grandchild", "child"],
      ["sibling", "root"],
    ]) {
      await repo.ensureRomeSession({
        id,
        parentSessionId,
        type: "subagent",
        name: id,
        agentName: "main",
      });
    }
    for (const id of ["root", "child", "grandchild", "sibling", "unrelated"]) {
      await repo.appendTraceBlocks({
        messageId: `${id}-trace`,
        sessionId: id,
        turnId: "old-turn",
        startSeq: 0,
        blocks: [{ type: "thinking", content: `${id} steps` }],
      });
    }
    rs.setSystemTime(new Date(lastMessageAt));
    await repo.addMessage("root-latest", "root", "user", "Continue");
    rs.useRealTimers();
    await repo.addMessage("unrelated-latest", "unrelated", "user", "Continue");
    const cutoff = sessionTraceCutoff(new Date("2026-10-24T12:00:00Z"));
    const options = { sessionActivityCutoff: cutoff };
    const query = rs.spyOn(testDb.db, "all");
    expect(
      (
        await repo.getTraceArchivedSessionIds(
          ["root", "child", "grandchild", "sibling", "unrelated"],
          cutoff,
        )
      ).sort(),
    ).toEqual(archived ? ["child", "grandchild", "root", "sibling"] : []);
    expect(query).toHaveBeenCalledTimes(1);
    query.mockRestore();
    expect(await repo.getTraceArchivedSessionIds(["grandchild"], cutoff)).toEqual(
      archived ? ["grandchild"] : [],
    );
    for (const id of ["root", "child", "grandchild", "sibling"]) {
      expect((await repo.getTraceContents(id, options))[0]?.traceArchived).toBe(
        archived ? true : undefined,
      );
      expect((await repo.getTraceContentByTurn(id, "old-turn", options))?.traceArchived).toBe(
        archived ? true : undefined,
      );
      expect((await repo.getMessageContentForDisplay(`${id}-trace`, options))?.traceArchived).toBe(
        archived ? true : undefined,
      );
    }
    const children = await repo.getTraceContentsByTurns(
      ["child", "grandchild"].map((sessionId) => ({ sessionId, turnId: "old-turn" })),
      options,
    );
    expect(children.map((row) => row.sessionId).sort()).toEqual(
      archived ? [] : ["child", "grandchild"],
    );
  });

  it("reactivates an idle branch and its descendants without reactivating ancestors or siblings", async () => {
    await repo.createSession("root", "Idle source");
    for (const [id, parentSessionId] of [
      ["branch", "root"],
      ["grandchild", "branch"],
      ["sibling", "root"],
    ]) {
      await repo.ensureRomeSession({
        id,
        name: id,
        parentSessionId,
        type: "fork",
        agentName: "main",
      });
    }
    const ids = ["root", "branch", "grandchild", "sibling"];
    for (const id of ids) {
      await repo.appendTraceBlocks({
        messageId: `${id}-trace`,
        sessionId: id,
        turnId: "old-turn",
        startSeq: 0,
        blocks: [{ type: "thinking", content: `${id} steps` }],
      });
    }
    await testDb.db.update(romeAgentMessages).set({ createdAt: new Date("2026-10-10T12:00:00Z") });
    const cutoff = sessionTraceCutoff(new Date("2026-10-24T12:00:00Z"));
    expect((await repo.getTraceArchivedSessionIds(ids, cutoff)).sort()).toEqual([...ids].sort());
    await repo.addMessage("branch-latest", "branch", "user", "Continue here");
    await testDb.db
      .update(romeAgentMessages)
      .set({ createdAt: new Date("2026-10-23T12:00:00Z") })
      .where(eq(romeAgentMessages.id, "branch-latest"));
    expect((await repo.getTraceArchivedSessionIds(ids, cutoff)).sort()).toEqual([
      "root",
      "sibling",
    ]);
    expect(await repo.getTraceArchivedSessionIds(["grandchild"], cutoff)).toEqual([]);
    const options = { sessionActivityCutoff: cutoff };
    for (const id of ["branch", "grandchild"]) {
      expect((await repo.getTraceContents(id, options))[0]?.content).toContain(`${id} steps`);
      expect((await repo.getTraceContentByTurn(id, "old-turn", options))?.content).toContain(
        `${id} steps`,
      );
      expect(
        (await repo.getMessageContentForDisplay(`${id}-trace`, options))?.traceArchived,
      ).toBeUndefined();
    }
  });

  it("filters owners before returning chats and preserves the all-owner default", async () => {
    await repo.createSession("legacy", "Legacy");
    await repo.createSession(
      "guardian",
      "Guardian",
      undefined,
      "default",
      null,
      null,
      null,
      "webchat",
      null,
      { ownerKey: "guardian" },
    );
    await repo.createSession(
      "visitor-a",
      "Visitor A",
      undefined,
      "default",
      null,
      null,
      null,
      "webchat",
      null,
      { ownerKey: "visitor:a" },
    );
    await repo.createSession(
      "visitor-b",
      "Visitor B",
      undefined,
      "default",
      null,
      null,
      null,
      "webchat",
      null,
      { ownerKey: "visitor:b" },
    );
    const ids = async (ownerKey?: string | null) =>
      (await repo.listSessions("all", ownerKey)).map((s) => s.id).sort();
    expect(await ids()).toEqual(["guardian", "legacy", "visitor-a", "visitor-b"]);
    expect(await ids("guardian")).toEqual(["guardian", "legacy"]);
    expect(await ids("visitor:a")).toEqual(["visitor-a"]);
    expect(await ids("visitor:b")).toEqual(["visitor-b"]);
    expect(await ids(null)).toEqual([]);
    await repo.archiveSession("visitor-a");
    expect(await repo.listSessions("active", "visitor:a")).toEqual([]);
    expect((await repo.listSessions("archived", "visitor:a")).map((s) => s.id)).toEqual([
      "visitor-a",
    ]);
  });

  it.each([
    "fork",
    "subagent",
  ] as const)("inherits %s ownership without overwriting an existing owner", async (type) => {
    await repo.createSession(
      "parent",
      "Parent",
      undefined,
      "default",
      null,
      null,
      null,
      "webchat",
      null,
      { ownerKey: "visitor:a" },
    );
    await repo.ensureRomeSession({
      id: "child",
      name: "Child",
      type,
      agentName: null,
      parentSessionId: "parent",
    });
    expect(await repo.getSessionOwnerKey("child")).toBe("visitor:a");
    expect((await repo.getSession("child"))?.parentSessionId).toBe("parent");
    await repo.ensureRomeSession({ id: "child", name: "Child", type, agentName: null });
    expect(await repo.getSessionOwnerKey("child")).toBe("visitor:a");
    await repo.ensureRomeSession({ id: "autonomous", name: "Autonomous", type, agentName: null });
    expect(await repo.getSessionOwnerKey("autonomous")).toBeNull();
  });

  it("inherits handoff ownership without setting branch lineage", async () => {
    await repo.createSession(
      "parent",
      "Parent",
      undefined,
      "default",
      null,
      null,
      null,
      "webchat",
      null,
      { ownerKey: "visitor:a" },
    );
    await repo.createSession(
      "handoff",
      "Handoff",
      undefined,
      "default",
      null,
      null,
      null,
      "webchat_handoff",
      null,
      { inheritOwnerFrom: "parent" },
    );
    expect(await repo.getSessionOwnerKey("handoff")).toBe("visitor:a");
    expect((await repo.getSession("handoff"))?.parentSessionId).toBeNull();
  });

  it.each([
    "automated::1::agent:core:main",
    "automated::1::app:daily-report",
    "automated::0::agent:coding:coding",
    "automated::0::app:daily-report",
    "automated::0::routine:Morning briefing",
    "automated::0::unknown",
    "core:concierge",
    "visitor:assistant",
    "automated:assistant",
  ])("keeps source %s separate from ownership and reads it for replies", async (senderId) => {
    await repo.createSession("source-chat", "Sources");
    const actor = { kind: "guardian" as const, userId: "seat", via: "loopback" as const };
    expect(
      await repo.recordUserInput("source-input", "source-chat", "[]", actor, {
        platform: "webchat",
        id: senderId,
      }),
    ).toBe(true);
    expect(await repo.getUserMessageSources("source-chat")).toEqual(
      new Map([["source-input", senderId]]),
    );
    expect(await repo.getUserMessageSources("source-chat", ["source-input"])).toEqual(
      new Map([["source-input", senderId]]),
    );
    expect((await repo.getUserMessageSources("source-chat", ["other"])).size).toBe(0);
    expect((await repo.getReplyTarget("source-chat", "source-input"))?.senderId).toBe(senderId);
    if (senderId.startsWith("automated::")) {
      expect((await repo.getUserMessageActors("source-chat")).get("source-input")?.kind).toBe(
        "guardian",
      );
    }
    expect(await repo.getReplyTarget("another-chat", "source-input")).toBeNull();
    expect(await repo.getSessionOwnerKey("source-chat")).toBeNull();
    await repo.recordUserInput("old-loopback", "source-chat", "[]", actor);
    expect((await repo.getUserMessageSources("source-chat")).has("old-loopback")).toBe(false);
    expect((await repo.getUserMessageActors("source-chat")).get("old-loopback")?.kind).toBe(
      "guardian",
    );
  });
  it("keeps the first input actor on retries by another person", async () => {
    await repo.createSession("chat", "Chat");
    const actor = { kind: "visitor" as const, accountId: "a", email: "a@example.com" };
    expect(await repo.recordUserInput("input", "chat", "[]", actor)).toBe(true);
    expect(await repo.recordUserInput("input", "chat", "[]", { kind: "anonymous" })).toBe(false);
    expect((await repo.getUserMessageActors("chat")).get("input")).toEqual(actor);
    expect((await repo.getUserMessageActors("chat", ["other"])).size).toBe(0);
    const guardian = {
      kind: "guardian" as const,
      userId: "seat",
      via: "cookie" as const,
      accountId: "guardian-account",
      email: "guardian@example.com",
    };
    await repo.recordUserInput("guardian-input", "chat", "[]", guardian);
    // A chat keeps who said a message by their account on it: the guardian's.
    expect((await repo.getUserMessageActors("chat")).get("guardian-input")).toMatchObject({
      kind: "guardian",
    });
    expect(await repo.getSessionOwnerKey("chat")).toBeNull();
  });

  it("attributes a person-created fork and only its opening user input", async () => {
    // A fork stands in no chat until it is promoted, so it keeps its own lines.
    await repo.ensureRomeSession({ id: "fork", type: "fork", name: "Fork", agentName: null });
    await repo.addMessage("prompt", "fork", "user", "[]", "fork-turn");
    await repo.addMessage("reply", "fork", "assistant", "[]", "fork-turn");
    const actor = { kind: "visitor" as const, accountId: "b", email: "b@example.com" };
    await repo.attributePersonFork("fork", "fork-turn", actor);
    expect(await repo.getSessionOwnerKey("fork")).toBe("visitor:b");
    const messages = await testDb.db.select().from(romeAgentMessages);
    expect(messages.find((m) => m.id === "prompt")?.actor).toEqual(actor);
    expect(messages.find((m) => m.id === "reply")?.actor).toBeNull();
  });

  it("keeps a task chat's owner on a fork another person made", async () => {
    await repo.createSession(
      "task",
      "Task",
      undefined,
      undefined,
      undefined,
      undefined,
      null,
      "webchat",
      null,
      { ownerKey: "guardian" },
    );
    await repo.setSessionTrigger("task", { triggerKind: "concierge", triggerName: "Task" });
    await repo.ensureRomeSession({
      id: "fork",
      type: "fork",
      name: "Fork",
      agentName: null,
      parentSessionId: "task",
    });
    await repo.addMessage("prompt", "fork", "user", "[]", "fork-turn");
    const actor = { kind: "visitor" as const, accountId: "b", email: "b@example.com" };
    await repo.attributePersonFork("fork", "fork-turn", actor);
    expect(await repo.getSessionOwnerKey("fork")).toBe("guardian");
    const messages = await testDb.db.select().from(romeAgentMessages);
    expect(messages.find((m) => m.id === "prompt")?.actor).toEqual(actor);
  });

  it("pushes every sent message to open chats", async () => {
    await repo.createSession("sent-session", "Sent");
    const pushed: string[] = [];
    const stop = repo.onMessageInserted((message) => pushed.push(message.id));
    try {
      await repo.addSentMessage(
        "live",
        "sent-session",
        [{ type: "text", content: "a" }],
        "live-turn",
      );
      await repo.addSentMessage(
        "later",
        "sent-session",
        [{ type: "text", content: "b" }],
        "turn-2",
      );
      await repo.addSentMessage("bare", "sent-session", [{ type: "text", content: "c" }], null);
    } finally {
      stop();
    }

    expect(pushed).toEqual(["live", "later", "bare"]);
    const messages = await repo.getMessages("sent-session");
    expect(messages.map((message) => [message.id, message.turnId]).sort()).toEqual([
      ["bare", null],
      ["later", "turn-2"],
      ["live", "live-turn"],
    ]);
  });

  // A chat is stored as a channel row, and every chat reader still reports it
  // as `webchat`.
  it("stores a chat as a webchat channel row and reads it as a chat", async () => {
    await repo.createSession("chat-1", "Chat", undefined, "Rome", null, "/work/rome");
    await repo.addMessage(
      "m-1",
      "chat-1",
      "user",
      JSON.stringify([{ type: "text", content: "find the needle" }]),
    );

    const [stored] = await testDb.db
      .select({ type: romeSessions.type, sourceChannel: romeSessions.sourceChannel })
      .from(romeSessions)
      .where(eq(romeSessions.id, "chat-1"));
    expect(stored).toEqual({ type: "channel", sourceChannel: "webchat" });

    const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);
    expect((await repo.getSession("chat-1"))?.type).toBe("webchat");
    expect(ids(await repo.listSessions())).toEqual(["chat-1"]);
    expect(ids((await repo.listSessionsPage()).sessions)).toEqual(["chat-1"]);
    expect(ids((await repo.listSessionsByProjectPath("/work/rome")).sessions)).toEqual(["chat-1"]);
    expect((await repo.searchSessionMessages("needle")).map((hit) => hit.session.id)).toEqual([
      "chat-1",
    ]);
    expect(
      (await repo.getHistoryMessages(null, new Date(0))).map((message) => message.sessionId),
    ).toEqual(["chat-1"]);

    await repo.archiveSession("chat-1");
    await repo.pinSession("chat-1");
    const archived = await repo.getSession("chat-1");
    expect(archived?.archivedAt).not.toBeNull();
    expect(archived?.pinnedAt).not.toBeNull();
    expect(ids(await repo.listSessions("archived"))).toEqual(["chat-1"]);

    const settings = new ChatSettingsRepository(testDb.db, testChatsWiring(testDb.db));
    expect(settings.listKnown({})).toEqual([]);
  });

  it("persists input identity, consumption binding, and uncertain recovery without replay", async () => {
    await repo.createSession("input-session", "Inputs");
    expect(await repo.recordUserInput("first", "input-session", "[]")).toBe(true);
    expect(await repo.recordUserInput("first", "input-session", "[]")).toBe(false);
    await repo.recordUserInput("second", "input-session", "[]");
    await repo.updateUserInput("input-session", {
      type: "input_status",
      inputId: "first",
      turnId: "turn-a",
      state: "consumed",
    });
    await repo.updateUserInput("input-session", {
      type: "input_status",
      inputId: "second",
      turnId: "turn-a",
      state: "accepted",
    });
    await repo.recoverInterruptedInputs();
    expect(await repo.getUserInput("input-session", "first")).toEqual({
      turnId: "turn-a",
      inputState: "consumed",
    });
    expect(await repo.getUserInput("input-session", "second")).toEqual({
      turnId: "turn-a",
      inputState: "unknown",
    });
    await repo.updateUserInput("input-session", {
      type: "input_status",
      inputId: "second",
      turnId: "turn-b",
      state: "consumed",
    });
    expect(
      (await repo.getMessages("input-session")).map(({ id, turnId }) => ({ id, turnId })),
    ).toEqual([
      { id: "first", turnId: "turn-a" },
      { id: "second", turnId: "turn-b" },
    ]);
  });

  it("ends the turns a stopped process left open, however long Rome was down", async () => {
    const start = (turnId: string) => ({ type: "turn_start", turnId, agent: "main" });
    const end = (turnId: string) => ({
      type: "turn_end",
      turnId,
      status: "completed",
      durationMs: 1,
    });
    const trace = (sessionId: string, messageId: string, blocks: unknown[]) =>
      repo.appendTraceBlocks({ messageId, sessionId, turnId: messageId, startSeq: 0, blocks });
    for (const id of ["sess-crashed", "sess-done", "sess-second", "sess-old"]) {
      await repo.createSession(id, id);
    }
    rs.useFakeTimers({ toFake: ["Date"] });
    try {
      rs.setSystemTime(new Date("2026-09-25T12:00:00Z"));
      await trace("sess-old", "trace-old", [start("turn-old"), { type: "text", content: "…" }]);
      rs.setSystemTime(new Date("2026-10-01T11:00:00Z"));
      await trace("sess-crashed", "trace-crashed", [
        start("turn-crashed"),
        { type: "tool_use", id: "tu-1", tool: "execute_action", input: {} },
      ]);
      await trace("sess-done", "trace-done", [start("turn-done"), end("turn-done")]);
      await trace("sess-second", "trace-second", [start("turn-1"), end("turn-1"), start("turn-2")]);
    } finally {
      rs.useRealTimers();
    }

    // Rome comes back with real timers, weeks after these traces: the window
    // counts from the newest trace, not from now.
    const day = 24 * 60 * 60 * 1000;
    await expect(repo.endInterruptedTurns(day)).resolves.toHaveLength(2);

    const blocks = async (sessionId: string) =>
      JSON.parse((await repo.getTraceContents(sessionId))[0]!.content) as Record<string, unknown>[];
    expect((await blocks("sess-crashed")).slice(-2)).toEqual([
      { type: "error", error: INTERRUPTED_TURN_ERROR, agent: "main" },
      {
        type: "turn_end",
        turnId: "turn-crashed",
        status: "error",
        durationMs: 0,
        agent: "main",
      },
    ]);
    expect((await blocks("sess-second")).at(-1)).toMatchObject({
      type: "turn_end",
      turnId: "turn-2",
      status: "error",
    });
    expect(await blocks("sess-done")).toHaveLength(2);
    expect(await blocks("sess-old")).toHaveLength(2);

    const failed = Object.fromEntries(
      (await repo.listSessions()).map((row) => [row.id, row.lastTurnFailed]),
    );
    expect(failed).toMatchObject({
      "sess-crashed": true,
      "sess-second": true,
      "sess-done": false,
      "sess-old": false,
    });
    await expect(repo.endInterruptedTurns(day)).resolves.toHaveLength(0);
  });

  it("fails the subagents an interrupted turn was still waiting on", async () => {
    const call = (toolUseId: string, agentName: string) => ({
      toolUseId,
      agentName,
      sessionId: `child-${toolUseId}`,
      turnId: `child-turn-${toolUseId}`,
    });
    const started = (toolUseId: string, agentName: string) => ({
      type: "subagent_start",
      ...call(toolUseId, agentName),
      input: { prompt: "Look it up" },
      agent: "main",
    });
    await repo.createSession("sess-parent", "Parent");
    await repo.appendTraceBlocks({
      messageId: "trace-parent",
      sessionId: "sess-parent",
      turnId: "trace-parent",
      startSeq: 0,
      blocks: [
        // A turn that already ended keeps what it recorded.
        { type: "turn_start", turnId: "turn-1", agent: "main" },
        started("tu-earlier", "assistant:explore"),
        { type: "turn_end", turnId: "turn-1", status: "error", durationMs: 5 },
        { type: "turn_start", turnId: "turn-2", agent: "main" },
        started("tu-done", "assistant:explore"),
        started("tu-explore", "assistant:explore"),
        {
          type: "subagent_result",
          ...call("tu-done", "assistant:explore"),
          status: "completed",
          output: "notes",
          agent: "main",
        },
        started("tu-assistant", "assistant:assistant"),
      ],
    });

    const day = 24 * 60 * 60 * 1000;
    await expect(repo.endInterruptedTurns(day)).resolves.toHaveLength(1);

    const blocks = async () =>
      JSON.parse((await repo.getTraceContents("sess-parent"))[0]!.content) as Record<
        string,
        unknown
      >[];
    const failed = (toolUseId: string, agentName: string) => ({
      type: "subagent_result",
      ...call(toolUseId, agentName),
      status: "failed",
      error: { message: INTERRUPTED_TURN_ERROR },
      agent: "main",
    });
    expect((await blocks()).slice(-4)).toEqual([
      failed("tu-explore", "assistant:explore"),
      failed("tu-assistant", "assistant:assistant"),
      { type: "error", error: INTERRUPTED_TURN_ERROR, agent: "main" },
      { type: "turn_end", turnId: "turn-2", status: "error", durationMs: 0, agent: "main" },
    ]);

    await expect(repo.endInterruptedTurns(day)).resolves.toHaveLength(0);
    const results = (await blocks()).filter((block) => block.type === "subagent_result");
    expect(results.map((block) => block.toolUseId)).toEqual([
      "tu-done",
      "tu-explore",
      "tu-assistant",
    ]);
  });

  it("lists sessions with message counts and project names", async () => {
    await repo.createSession("sess-1", "Chat A", "guardian-1");
    await repo.createSession("sess-2", "Chat B");
    await repo.updateSessionProject("sess-1", "alpha");
    await repo.addMessage("msg-1", "sess-1", "user", "[]");

    const sessions = await repo.listSessions();

    expect(sessions).toHaveLength(2);
    const first = sessions.find((session) => session.id === "sess-1");
    expect(first).toMatchObject({
      id: "sess-1",
      personaId: "guardian-1",
      projectName: "alpha",
      projectPath: "alpha",
      messageCount: 1,
    });

    const second = sessions.find((session) => session.id === "sess-2");
    expect(second).toMatchObject({
      id: "sess-2",
      projectName: "default",
      projectPath: "default",
      messageCount: 0,
    });
  });

  it("leaves a chat with an app that is not installed out of every list, and finds it by id", async () => {
    const withApp = (id: string, appId: string | null) =>
      repo.createSession(
        id,
        id,
        undefined,
        undefined,
        null,
        undefined,
        null,
        "webchat",
        null,
        {},
        null,
        "auto",
        appId,
      );
    await withApp("plain", null);
    await withApp("weather-main", "weather");
    await withApp("notes-topic", "notes");
    const textMessage = JSON.stringify([{ type: "text", content: "rain later" }]);
    for (const id of ["plain", "weather-main", "notes-topic"]) {
      await repo.addMessage(`m-${id}`, id, "user", textMessage);
    }
    const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id).sort();
    const listed = async () => ({
      list: ids(await repo.listSessions("all")),
      page: ids((await repo.listSessionsPage()).sessions),
      project: ids((await repo.listSessionsByProjectPath("default")).sessions),
      search: ids((await repo.searchSessionMessages("rain")).map((match) => match.session)),
    });
    const every = ["notes-topic", "plain", "weather-main"];
    expect(await listed()).toEqual({ list: every, page: every, project: every, search: every });

    let installed = ["weather"];
    repo.hideChatsOfUninstalledApps(() => installed);
    const shown = ["plain", "weather-main"];
    expect(await listed()).toEqual({ list: shown, page: shown, project: shown, search: shown });
    expect((await repo.listSessionsPage()).total).toBe(2);
    // A hidden chat's newer match takes no place in a search's limit.
    await repo.addMessage("m-notes-late", "notes-topic", "user", textMessage);
    expect(
      ids((await repo.searchSessionMessages("rain", { sessionLimit: 1 })).map((m) => m.session)),
    ).toHaveLength(1);
    expect(
      (await repo.searchSessionMessages("rain", { sessionLimit: 1 })).map((m) => m.session.id),
    ).not.toContain("notes-topic");
    await expect(repo.getSession("notes-topic")).resolves.toMatchObject({ id: "notes-topic" });
    // No app installed: only chats with none.
    installed = [];
    expect((await listed()).list).toEqual(["plain"]);
    // Installed again, its chats come back.
    installed = ["notes", "weather"];
    expect((await listed()).list).toEqual(every);
  });

  describe("channel conversation continuity", () => {
    const textContent = (text: string) => JSON.stringify([{ type: "text", content: text }]);

    it("finds a conversation by its channel address", async () => {
      await repo.createSession("chat-1", "Webchat chat");
      const channel = await repo.ensureChannelChat({
        channel: "telegram",
        threadId: "thread-1",
        agentName: "main",
      });
      // A fork copies its parent's address but is not the conversation.
      await repo.ensureRomeSession({
        id: "fork-1",
        name: "recap: Webchat chat",
        type: "fork",
        agentName: null,
        sourceChannel: "webchat",
        sourceThreadId: "chat-1",
        parentSessionId: "chat-1",
      });

      expect(await repo.findChatIdByAddress("webchat", "chat-1")).toBe("chat-1");
      expect(await repo.findChatIdByAddress("telegram", "thread-1")).toBe(channel.id);
      expect(await repo.findChatIdByAddress("telegram", "thread-2")).toBeNull();
    });

    it("finds a chat by its webchat address like any channel conversation", async () => {
      await repo.createSession("chat-1", "Webchat chat");

      const conversation = await repo.ensureChannelChat({
        channel: "webchat",
        threadId: "chat-1",
        agentName: "main",
      });

      expect(conversation.id).toBe("chat-1");
      expect(await repo.getSession("channel:webchat:chat-1")).toBeNull();
    });

    it("refuses a webchat address that names no chat", async () => {
      await repo.createSession("chat-1", "Webchat chat");
      await repo.deleteSession("chat-1");

      await expect(
        repo.ensureChannelChat({
          channel: "webchat",
          threadId: "chat-1",
          agentName: "main",
        }),
      ).rejects.toThrow("No chat at webchat address chat-1");
      expect(await repo.getSession("chat-1")).toBeNull();
    });

    it("places a chat at its own address whatever thread id the caller names", async () => {
      await repo.ensureRomeSession({
        id: "chat-1",
        type: "webchat",
        name: "Chat",
        agentName: null,
        sourceChannel: "webchat",
        sourceThreadId: "another-chat",
      });

      expect((await repo.getSession("chat-1"))?.sourceThreadId).toBe("chat-1");
    });

    it("places a webchat channel row at its own address with an unread clock", async () => {
      await repo.ensureRomeSession({
        id: "chat-1",
        type: "channel",
        name: "Chat",
        agentName: null,
        sourceChannel: "webchat",
        sourceThreadId: "another-chat",
      });

      const row = await repo.getSession("chat-1");
      expect(row?.sourceThreadId).toBe("chat-1");
      expect(row?.lastSeenActivityAt).not.toBeNull();
    });

    it("keeps one thread session while refreshing its routing from the parent", async () => {
      const first = await repo.ensureChannelChat({
        channel: "discord",
        threadId: "thread-1",
        parentThreadId: "channel-1",
        threadName: "Sprint planning",
        threadType: "group",
        agentName: "main",
      });
      await testDb.db
        .update(romeSessions)
        .set({ agentName: "release-agent" })
        .where(eq(romeSessions.id, channelChatId("discord", "channel-1")));
      const second = await repo.ensureChannelChat({
        channel: "discord",
        threadId: "thread-1",
        parentThreadId: "channel-1",
        agentName: "release-agent",
      });

      expect(first).toEqual({
        id: channelChatId("discord", "thread-1"),
        agentName: null,
      });
      expect(second).toEqual({ ...first, agentName: "release-agent" });

      const rows = await testDb.db.select().from(romeSessions).where(eq(romeSessions.id, first.id));
      expect(rows[0]).toMatchObject({
        parentSessionId: channelChatId("discord", "channel-1"),
        sourceChannel: "discord",
        sourceThreadId: "thread-1",
        agentName: "release-agent",
        type: "channel",
      });
      const parentRows = await testDb.db
        .select()
        .from(romeSessions)
        .where(eq(romeSessions.id, channelChatId("discord", "channel-1")));
      expect(parentRows[0]?.agentName).toBe("release-agent");
    });

    it("backfills a conversation saved under its address, then keeps the name", async () => {
      const address = { channel: "feishu", threadId: "oc_chat", agentName: "main" };
      const { id } = await repo.ensureChannelChat(address);
      const read = async () =>
        (
          await testDb.db
            .select({ name: romeSessions.name, sourceThreadName: romeSessions.sourceThreadName })
            .from(romeSessions)
            .where(eq(romeSessions.id, id))
        )[0];

      await repo.ensureChannelChat({ ...address, threadName: "Design Team" });
      expect(await read()).toEqual({ name: "Design Team", sourceThreadName: "Design Team" });

      await repo.ensureChannelChat({ ...address, threadName: "Design Guild" });
      expect(await read()).toEqual({ name: "Design Team", sourceThreadName: "Design Team" });
    });

    it("backfills a row the settings page saved under the bare chat id", async () => {
      const id = channelChatId("feishu", "oc_chat");
      await repo.ensureRomeSession({
        id,
        name: "oc_chat",
        type: "channel",
        agentName: null,
        sourceChannel: "feishu",
        sourceThreadId: "oc_chat",
        sourceThreadName: "oc_chat",
      });

      await repo.ensureChannelChat({
        channel: "feishu",
        threadId: "oc_chat",
        threadName: "Design Team",
        agentName: "main",
      });

      const [row] = await testDb.db.select().from(romeSessions).where(eq(romeSessions.id, id));
      expect(row).toMatchObject({ name: "Design Team", sourceThreadName: "Design Team" });
    });

    it("keeps an email thread named after its first subject", async () => {
      const address = { channel: "email", threadId: "thread-1", agentName: "main" };
      const { id } = await repo.ensureChannelChat({ ...address, threadName: "Budget" });

      await repo.ensureChannelChat({ ...address, threadName: "Re: Budget" });

      const [row] = await testDb.db.select().from(romeSessions).where(eq(romeSessions.id, id));
      expect(row).toMatchObject({ name: "Budget", sourceThreadName: "Budget" });
    });

    it("deduplicates webhook retries within a conversation but not across conversations", async () => {
      const first = await repo.ensureChannelChat({
        channel: "telegram",
        threadId: "chat-1",
        agentName: "main",
      });
      const second = await repo.ensureChannelChat({
        channel: "telegram",
        threadId: "chat-2",
        agentName: "main",
      });
      const message = {
        role: "user" as const,
        content: textContent("hello"),
        platformMessageId: "42",
      };

      await expect(
        repo.addConversationMessage({ ...message, sessionId: first.id }),
      ).resolves.toEqual({ inserted: true });
      await expect(
        repo.addConversationMessage({ ...message, sessionId: first.id }),
      ).resolves.toEqual({ inserted: false });
      await expect(
        repo.addConversationMessage({ ...message, sessionId: second.id }),
      ).resolves.toEqual({ inserted: true });
    });

    describe("addConversationMessage atomicity", () => {
      it("writes the message and the session activity update through one transaction", async () => {
        const conversation = await repo.ensureChannelChat({
          channel: "telegram",
          threadId: "atomic-single-transaction",
          agentName: "main",
        });
        const { db, statements } = trackStatements(testDb.db);
        const trackedRepo = new ChatsWebChatRepository(db);

        await expect(
          trackedRepo.addConversationMessage({
            sessionId: conversation.id,
            role: "user",
            content: textContent("hello"),
            platformMessageId: "atomic-1",
            createdAt: new Date("2026-08-03T09:00:00.000Z"),
          }),
        ).resolves.toEqual({ inserted: true });

        expect(statements).toEqual(["transaction"]);
      });

      it("returns { inserted: false } for a duplicate platform message id without advancing session activity", async () => {
        const conversation = await repo.ensureChannelChat({
          channel: "telegram",
          threadId: "atomic-duplicate",
          agentName: "main",
        });
        const message = {
          sessionId: conversation.id,
          role: "user" as const,
          content: textContent("hello"),
          platformMessageId: "atomic-duplicate-1",
        };
        await expect(
          repo.addConversationMessage({
            ...message,
            createdAt: new Date("2026-08-03T09:00:00.000Z"),
          }),
        ).resolves.toEqual({ inserted: true });
        const [afterInsert] = await testDb.db
          .select()
          .from(romeSessions)
          .where(eq(romeSessions.id, conversation.id));

        await expect(
          repo.addConversationMessage({
            ...message,
            content: textContent("hello again"),
            createdAt: new Date("2026-08-03T10:00:00.000Z"),
          }),
        ).resolves.toEqual({ inserted: false });

        const [afterDuplicate] = await testDb.db
          .select()
          .from(romeSessions)
          .where(eq(romeSessions.id, conversation.id));
        expect(afterDuplicate.activityAt.getTime()).toBe(afterInsert.activityAt.getTime());
        const rows = await testDb.db
          .select({ content: romeAgentMessages.content })
          .from(romeAgentMessages)
          .where(eq(romeAgentMessages.sessionId, conversation.id));
        expect(rows).toEqual([{ content: textContent("hello") }]);
      });

      it("leaves no message row behind when the session activity update fails", async () => {
        const conversation = await repo.ensureChannelChat({
          channel: "telegram",
          threadId: "atomic-rollback",
          agentName: "main",
        });
        const [before] = await testDb.db
          .select()
          .from(romeSessions)
          .where(eq(romeSessions.id, conversation.id));
        // Fail the activity write at the database, the way a constraint or a
        // disk error would, so the assertion is about the rollback and not
        // about a stubbed repository method.
        testDb.db.run(sql`
          CREATE TRIGGER reject_session_activity_update
          BEFORE UPDATE OF activity_at ON rome_sessions
          BEGIN
            SELECT RAISE(ABORT, 'session activity update failed');
          END;
        `);

        await expect(
          repo.addConversationMessage({
            sessionId: conversation.id,
            role: "user",
            content: textContent("hello"),
            platformMessageId: "atomic-rollback-1",
            createdAt: new Date("2026-08-03T09:00:00.000Z"),
          }),
        ).rejects.toThrow(/session activity update failed/);

        const rows = await testDb.db
          .select()
          .from(romeAgentMessages)
          .where(eq(romeAgentMessages.sessionId, conversation.id));
        expect(rows).toEqual([]);
        const [after] = await testDb.db
          .select()
          .from(romeSessions)
          .where(eq(romeSessions.id, conversation.id));
        expect(after.activityAt.getTime()).toBe(before.activityAt.getTime());
      });
    });
  });

  describe("searchSessionMessages", () => {
    const textMessage = (text: string) => JSON.stringify([{ type: "text", content: text }]);

    it("matches user and assistant transcript text, one hit per session", async () => {
      await repo.createSession("sess-a", "Alpha");
      await repo.createSession("sess-b", "Beta");
      await repo.addMessage("m1", "sess-a", "user", textMessage("Deploy the staging server"));
      await repo.addMessage("m2", "sess-a", "assistant", textMessage("Staging deploy scheduled"));
      await repo.addMessage("m3", "sess-b", "user", textMessage("Unrelated grocery list"));

      const results = await repo.searchSessionMessages("staging deploy");

      expect(results).toHaveLength(1);
      expect(results[0].session.id).toBe("sess-a");
      // Most recent matching message in the session wins.
      expect(results[0].message).toMatchObject({ id: "m2", role: "assistant" });
      expect(results[0].message.snippet).toContain("Staging deploy scheduled");
    });

    it("never matches trace rows, non-text blocks, or JSON structure", async () => {
      await repo.createSession("sess-a", "Alpha");
      await repo.addMessage("m1", "sess-a", "trace", textMessage("staging secrets in trace"));
      await repo.addMessage(
        "m2",
        "sess-a",
        "assistant",
        JSON.stringify([{ type: "tool_use", content: "staging", input: { cmd: "staging" } }]),
      );

      // "content" appears as a JSON key in every stored message; text-only
      // extraction must keep it from matching.
      expect(await repo.searchSessionMessages("staging")).toEqual([]);
      expect(await repo.searchSessionMessages("content")).toEqual([]);
    });

    it("ellipsizes long matches into a snippet around the hit", async () => {
      await repo.createSession("sess-a", "Alpha");
      const padding = "lorem ipsum ".repeat(40);
      await repo.addMessage(
        "m1",
        "sess-a",
        "user",
        textMessage(`${padding} the needle sits here ${padding}`),
      );

      const results = await repo.searchSessionMessages("needle");

      expect(results).toHaveLength(1);
      const snippet = results[0].message.snippet;
      expect(snippet).toContain("needle");
      expect(snippet.startsWith("…")).toBe(true);
      expect(snippet.endsWith("…")).toBe(true);
      expect(snippet.length).toBeLessThan(200);
    });

    it("requires all terms in the same message and honors the session limit", async () => {
      await repo.createSession("sess-a", "Alpha");
      await repo.createSession("sess-b", "Beta");
      // Terms split across two messages of sess-a: no match.
      await repo.addMessage("m1", "sess-a", "user", textMessage("alpha only here"));
      await repo.addMessage("m2", "sess-a", "assistant", textMessage("omega only here"));
      await repo.addMessage("m3", "sess-b", "user", textMessage("alpha and omega together"));

      expect(await repo.searchSessionMessages("alpha omega")).toMatchObject([
        { session: { id: "sess-b" } },
      ]);

      const limited = await repo.searchSessionMessages("only", { sessionLimit: 1 });
      expect(limited).toHaveLength(1);
    });
  });

  it("lists sessions filtered by project path in the database", async () => {
    await repo.createSession("sess-alpha", "Chat Alpha", undefined, "alpha", null, "alpha");
    await repo.createSession(
      "sess-alpha-nested",
      "Chat Nested",
      undefined,
      "nested",
      null,
      "alpha/nested",
    );
    await repo.createSession("sess-legacy", "Chat Legacy", undefined, "legacy", null, null);
    await repo.createSession("sess-other", "Chat Other", undefined, "other", null, "other");
    await repo.addMessage("msg-alpha", "sess-alpha", "user", "[]");
    await repo.addMessage("msg-legacy", "sess-legacy", "user", "[]");

    const alphaSessions = await repo.listSessionsByProjectPath("alpha");
    const nestedSessions = await repo.listSessionsByProjectPath("alpha/nested");
    const nullPathSessions = await repo.listSessionsByProjectPath("legacy");

    expect(alphaSessions.sessions.map((session) => session.id)).toEqual(["sess-alpha"]);
    expect(nestedSessions.sessions.map((session) => session.id)).toEqual(["sess-alpha-nested"]);
    expect(alphaSessions.sessions[0]).toMatchObject({
      id: "sess-alpha",
      messageCount: 1,
      projectName: "alpha",
      projectPath: "alpha",
    });
    expect(nullPathSessions).toMatchObject({ nextCursor: null, sessions: [], total: 0 });
  });

  it("lists distinct session project paths", async () => {
    await repo.createSession("sess-alpha", "Chat Alpha", undefined, "alpha", null, "alpha");
    await repo.createSession(
      "sess-alpha-nested",
      "Chat Nested",
      undefined,
      "nested",
      null,
      "alpha/nested",
    );
    await repo.createSession("sess-alpha-2", "Chat Alpha 2", undefined, "alpha", null, "alpha");
    await repo.createSession("sess-legacy", "Chat Legacy", undefined, "legacy", null, null);

    await expect(repo.listProjectPaths()).resolves.toEqual(["default", "alpha", "alpha/nested"]);
  });

  it("stores first-class projects independently from sessions", async () => {
    const project = await repo.createProject("Alpha", "alpha");

    await expect(repo.getProjectByPath("alpha")).resolves.toMatchObject({
      id: project.id,
      name: "Alpha",
      path: "alpha",
      archivedAt: null,
    });
    await expect(repo.listProjectPaths()).resolves.toContain("alpha");
  });

  it("archives project rows by path prefix", async () => {
    const archivedAt = new Date("2026-06-30T12:00:00.000Z");
    await repo.createProject("Alpha", "alpha");
    await repo.createProject("Nested", "alpha/nested");
    await repo.createProject("Alphabet", "alphabet");

    await repo.archiveProjectsByPathPrefix("alpha", { now: archivedAt });

    await expect(repo.getProjectByPath("alpha")).resolves.toBeNull();
    await expect(repo.getProjectByPath("alpha/nested")).resolves.toBeNull();
    await expect(repo.getProjectRecordByPath("alpha")).resolves.toMatchObject({
      path: "alpha",
      archivedAt,
    });
    await expect(repo.getProjectRecordByPath("alpha/nested")).resolves.toMatchObject({
      path: "alpha/nested",
      archivedAt,
    });
    await expect(repo.listProjectPaths()).resolves.toEqual(["default", "alphabet"]);
  });

  it("archives project rows with SQL LIKE wildcards literally", async () => {
    const archivedAt = new Date("2026-06-30T12:00:00.000Z");
    await repo.createProject("Wildcard", "alpha%");
    await repo.createProject("Wildcard Nested", "alpha%/nested");
    await repo.createProject("Alphabet Nested", "alphabet/nested");

    await repo.archiveProjectsByPathPrefix("alpha%", { now: archivedAt });

    await expect(repo.getProjectRecordByPath("alpha%")).resolves.toMatchObject({
      path: "alpha%",
      archivedAt,
    });
    await expect(repo.getProjectRecordByPath("alpha%/nested")).resolves.toMatchObject({
      path: "alpha%/nested",
      archivedAt,
    });
    await expect(repo.getProjectByPath("alphabet/nested")).resolves.toMatchObject({
      path: "alphabet/nested",
      archivedAt: null,
    });
  });

  it("deletes only archived project rows by path prefix", async () => {
    await repo.createProject("Alpha", "alpha");
    await repo.createProject("Alpha Nested", "alpha/nested");
    await repo.createProject("Alpha Active Child", "alpha/active");
    await repo.createProject("Alphabet", "alphabet");
    await repo.archiveProjectsByPathPrefix("alpha");
    await repo.unarchiveProjectsByPaths(["alpha/active"]);

    await expect(repo.deleteArchivedProjectsByPathPrefix("alpha")).resolves.toBe(2);

    await expect(repo.getProjectRecordByPath("alpha")).resolves.toBeNull();
    await expect(repo.getProjectRecordByPath("alpha/nested")).resolves.toBeNull();
    await expect(repo.getProjectByPath("alpha/active")).resolves.toMatchObject({
      path: "alpha/active",
      archivedAt: null,
    });
    await expect(repo.getProjectByPath("alphabet")).resolves.toMatchObject({
      path: "alphabet",
      archivedAt: null,
    });
  });

  it("deletes archived project rows with SQL LIKE wildcards literally", async () => {
    await repo.createProject("Wildcard", "alpha%");
    await repo.createProject("Wildcard Nested", "alpha%/nested");
    await repo.createProject("Alphabet Nested", "alphabet/nested");
    await repo.archiveProjectsByPathPrefix("alpha%");

    await expect(repo.deleteArchivedProjectsByPathPrefix("alpha%")).resolves.toBe(2);

    await expect(repo.getProjectRecordByPath("alpha%")).resolves.toBeNull();
    await expect(repo.getProjectRecordByPath("alpha%/nested")).resolves.toBeNull();
    await expect(repo.getProjectByPath("alphabet/nested")).resolves.toMatchObject({
      path: "alphabet/nested",
      archivedAt: null,
    });
  });

  it("deletes all session data by project path prefix", async () => {
    await repo.createSession("sess-alpha", "Alpha", undefined, "alpha", null, "alpha");
    await repo.createSession(
      "sess-alpha-child",
      "Alpha Child",
      undefined,
      "alpha",
      null,
      "alpha",
      "designer",
      "webchat_handoff",
    );
    await repo.createSession(
      "sess-alpha-nested",
      "Alpha Nested",
      undefined,
      "nested",
      null,
      "alpha/nested",
    );
    await repo.createSession("sess-alpha-legacy", "Alpha Legacy", undefined, "alpha", null, null);
    await repo.createSession("sess-alphabet", "Alphabet", undefined, "alphabet", null, "alphabet");
    await repo.createSession("sess-legacy-other", "Legacy Other", undefined, "other", null, null);
    await repo.addMessage("msg-alpha", "sess-alpha", "user", "[]", "turn-alpha");
    await repo.addMessage("msg-alpha-child", "sess-alpha-child", "assistant", "[]", "turn-child");
    await repo.addMessage("msg-alpha-nested", "sess-alpha-nested", "user", "[]", "turn-nested");
    await repo.addMessage("msg-alpha-legacy", "sess-alpha-legacy", "user", "[]", "turn-legacy");
    await repo.addMessage("msg-alphabet", "sess-alphabet", "user", "[]", "turn-alphabet");
    await repo.addMessage("msg-legacy-other", "sess-legacy-other", "user", "[]", "turn-other");
    await repo.appendTraceBlocks({
      messageId: "trace-alpha",
      sessionId: "sess-alpha",
      turnId: "turn-alpha",
      startSeq: 0,
      blocks: [{ type: "result", accounting: { costUsd: 0.5, usage: { inputTokens: 10 } } }],
    });
    await repo.insertTurnFeedback("sess-alpha", "turn-alpha", "positive", null);
    await repo.saveLayout("sess-alpha", [{ id: "projects", type: "projects" }]);
    await repo.createSharedChat({
      id: "share-alpha",
      sessionId: "sess-alpha",
      title: "Alpha share",
      snapshot: "{}",
      layout: "[]",
      projectPath: "alpha",
    });

    await expect(repo.listSessionRefsByProjectPathPrefix("alpha")).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "sess-alpha", type: "webchat", projectPath: "alpha" }),
        expect.objectContaining({
          id: "sess-alpha-child",
          type: "webchat_handoff",
          projectPath: "alpha",
        }),
        expect.objectContaining({
          id: "sess-alpha-nested",
          type: "webchat",
          projectPath: "alpha/nested",
        }),
      ]),
    );

    await expect(repo.deleteSessionsByProjectPathPrefix("alpha")).resolves.toBe(3);

    await expect(repo.getSession("sess-alpha")).resolves.toBeNull();
    await expect(repo.getSession("sess-alpha-child")).resolves.toBeNull();
    await expect(repo.getSession("sess-alpha-nested")).resolves.toBeNull();
    await expect(repo.getSession("sess-alpha-legacy")).resolves.toMatchObject({
      id: "sess-alpha-legacy",
      projectPath: null,
    });
    await expect(repo.getSession("sess-alphabet")).resolves.toMatchObject({ id: "sess-alphabet" });
    await expect(repo.getSession("sess-legacy-other")).resolves.toMatchObject({
      id: "sess-legacy-other",
    });
    await expect(repo.getMessages("sess-alpha")).resolves.toEqual([]);
    await expect(repo.getTraceContents("sess-alpha")).resolves.toEqual([]);
    await expect(repo.getTurnFeedback("sess-alpha", "turn-alpha")).resolves.toBeNull();
    await expect(repo.getLayout("sess-alpha")).resolves.toBeNull();
    await expect(repo.getSharedChat("share-alpha")).resolves.toBeNull();
    await expect(repo.getMessages("sess-alpha-legacy")).resolves.toHaveLength(1);
    await expect(repo.getMessages("sess-alphabet")).resolves.toHaveLength(1);
    await expect(repo.getMessages("sess-legacy-other")).resolves.toHaveLength(1);
  });

  it("does not cascade-delete ambiguous legacy sessions by project name", async () => {
    await repo.createSession("sess-nested", "Nested", undefined, "nested", null, "nested");
    await repo.createSession(
      "sess-legacy-nested",
      "Legacy Nested",
      undefined,
      "nested",
      null,
      null,
    );
    await repo.createSession(
      "sess-missing-nested",
      "Missing Nested",
      undefined,
      "nested",
      null,
      "missing/nested",
    );
    await repo.addMessage("msg-nested", "sess-nested", "user", "[]");
    await repo.addMessage("msg-legacy-nested", "sess-legacy-nested", "user", "[]");
    await repo.addMessage("msg-missing-nested", "sess-missing-nested", "user", "[]");

    await expect(repo.listSessionRefsByProjectPathPrefix("nested")).resolves.toEqual([
      expect.objectContaining({ id: "sess-nested", projectPath: "nested" }),
    ]);
    await expect(repo.deleteSessionsByProjectPathPrefix("nested")).resolves.toBe(1);

    await expect(repo.getSession("sess-nested")).resolves.toBeNull();
    await expect(repo.getSession("sess-legacy-nested")).resolves.toMatchObject({
      id: "sess-legacy-nested",
      projectPath: null,
    });
    await expect(repo.getSession("sess-missing-nested")).resolves.toMatchObject({
      id: "sess-missing-nested",
      projectPath: "missing/nested",
    });
    await expect(repo.getMessages("sess-legacy-nested")).resolves.toHaveLength(1);
    await expect(repo.getMessages("sess-missing-nested")).resolves.toHaveLength(1);
  });

  it("deletes sessions with SQL LIKE wildcards literally", async () => {
    await repo.createSession("sess-wild", "Wildcard", undefined, "alpha%", null, "alpha%");
    await repo.createSession(
      "sess-wild-nested",
      "Wildcard Nested",
      undefined,
      "nested",
      null,
      "alpha%/nested",
    );
    await repo.createSession(
      "sess-alphabet-nested",
      "Alphabet Nested",
      undefined,
      "nested",
      null,
      "alphabet/nested",
    );

    await expect(repo.listSessionRefsByProjectPathPrefix("alpha%")).resolves.toEqual([
      expect.objectContaining({ id: "sess-wild", projectPath: "alpha%" }),
      expect.objectContaining({ id: "sess-wild-nested", projectPath: "alpha%/nested" }),
    ]);
    await expect(repo.deleteSessionsByProjectPathPrefix("alpha%")).resolves.toBe(2);

    await expect(repo.getSession("sess-wild")).resolves.toBeNull();
    await expect(repo.getSession("sess-wild-nested")).resolves.toBeNull();
    await expect(repo.getSession("sess-alphabet-nested")).resolves.toMatchObject({
      id: "sess-alphabet-nested",
    });
  });

  describe("deleteSessionsByProjectPathPrefix id read", () => {
    it("reads the session ids inside the same transaction as the deletes", async () => {
      await repo.createSession("sess-tx", "Tx", undefined, "alpha", null, "alpha");
      const { db, statements } = trackStatements(testDb.db);
      const trackedRepo = new ChatsWebChatRepository(db);

      await expect(trackedRepo.deleteSessionsByProjectPathPrefix("alpha")).resolves.toBe(1);

      // A `select` on the connection before the transaction means the id list
      // was read in its own autocommit statement. What runs on the connection
      // once it is open is inside it: SQLite holds one transaction per
      // connection.
      expect(statements[0]).toBe("transaction");
    });

    it("deletes a session created for the project after the id read", async () => {
      await repo.createSession("sess-alpha", "Alpha", undefined, "alpha", null, "alpha");
      await repo.createSession("sess-other", "Other", undefined, "other", null, "other");

      // Stand in for the concurrent create that lands in the window between the
      // id read and the deletes. Reading the ids first leaves this session
      // pointing at a project that no longer exists.
      const original = testDb.db.transaction.bind(testDb.db);
      const spy = rs
        .spyOn(testDb.db, "transaction")
        .mockImplementation((cb: Parameters<typeof original>[0]) => {
          const now = new Date();
          testDb.db
            .insert(romeSessions)
            .values({
              id: "sess-alpha-raced",
              name: "Alpha Raced",
              projectName: "alpha",
              projectPath: "alpha",
              type: "webchat",
              createdAt: now,
              activityAt: now,
            })
            .run();
          return original(cb);
        });

      await expect(repo.deleteSessionsByProjectPathPrefix("alpha")).resolves.toBe(2);
      spy.mockRestore();

      await expect(repo.listSessionRefsByProjectPathPrefix("alpha")).resolves.toEqual([]);
      await expect(repo.getSession("sess-alpha")).resolves.toBeNull();
      await expect(repo.getSession("sess-alpha-raced")).resolves.toBeNull();
      await expect(repo.getSession("sess-other")).resolves.toMatchObject({ id: "sess-other" });
    });

    it("returns 0 and deletes nothing when no session matches the prefix", async () => {
      await repo.createSession("sess-other", "Other", undefined, "other", null, "other");

      await expect(repo.deleteSessionsByProjectPathPrefix("alpha")).resolves.toBe(0);

      await expect(repo.getSession("sess-other")).resolves.toMatchObject({ id: "sess-other" });
    });
  });

  it("pages project sessions by latest chat activity", async () => {
    rs.useFakeTimers();
    rs.setSystemTime(new Date("2029-01-01T00:00:00.000Z"));
    await repo.createSession("sess-old", "Old Chat", undefined, "alpha", null, "alpha");
    await repo.createSession("sess-new", "New Chat", undefined, "alpha", null, "alpha");
    rs.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    await repo.addMessage("msg-old", "sess-old", "user", "[]");
    rs.setSystemTime(new Date("2030-01-01T00:00:01.000Z"));
    await repo.addMessage("msg-old-latest", "sess-old", "assistant", "[]");

    const firstPage = await repo.listSessionsByProjectPath("alpha", { limit: 1 });
    const secondPage = await repo.listSessionsByProjectPath("alpha", {
      cursor: firstPage.nextCursor ?? undefined,
      limit: 1,
    });

    expect(firstPage.sessions.map((session) => session.id)).toEqual(["sess-old"]);
    expect(firstPage.nextCursor).toEqual(expect.any(String));
    expect(firstPage.total).toBe(2);
    expect(secondPage.sessions.map((session) => session.id)).toEqual(["sess-new"]);
    expect(secondPage.nextCursor).toBeNull();
  });

  it("pages all sessions by latest chat activity including null project paths", async () => {
    rs.useFakeTimers();
    rs.setSystemTime(new Date("2029-01-01T00:00:00.000Z"));
    await repo.createSession("sess-alpha", "Alpha Chat", undefined, "alpha", null, "alpha");
    await repo.createSession("sess-null", "Legacy Chat", undefined, "legacy", null, null);
    await repo.createSession("sess-other", "Other Chat", undefined, "other", null, "other");
    rs.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    await repo.addMessage("msg-alpha", "sess-alpha", "user", "[]");
    rs.setSystemTime(new Date("2030-01-03T00:00:00.000Z"));
    await repo.addMessage("msg-null", "sess-null", "user", "[]");
    rs.setSystemTime(new Date("2030-01-02T00:00:00.000Z"));
    await repo.addMessage("msg-other", "sess-other", "assistant", "[]");

    const firstPage = await repo.listSessionsPage({ limit: 2 });
    const secondPage = await repo.listSessionsPage({
      cursor: firstPage.nextCursor ?? undefined,
      limit: 2,
    });

    expect(firstPage.sessions.map((session) => session.id)).toEqual(["sess-null", "sess-other"]);
    expect(firstPage.sessions[0]).toMatchObject({
      id: "sess-null",
      messageCount: 1,
      projectPath: null,
    });
    expect(firstPage.total).toBe(3);
    expect(firstPage.nextCursor).toEqual(expect.any(String));
    expect(secondPage.sessions.map((session) => session.id)).toEqual(["sess-alpha"]);
    expect(secondPage.nextCursor).toBeNull();
  });

  it("tracks unread state from session activity", async () => {
    rs.useFakeTimers();
    rs.setSystemTime(new Date("2029-01-01T00:00:00.000Z"));
    await repo.createSession("sess-read", "Read Chat");
    await expect(repo.getSession("sess-read")).resolves.toMatchObject({
      activityAt: new Date("2029-01-01T00:00:00.000Z"),
      lastSeenActivityAt: new Date("2029-01-01T00:00:00.000Z"),
    });

    rs.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    await repo.addMessage("msg-read", "sess-read", "assistant", "[]");
    let sessions = await repo.listSessions();
    expect(sessions.find((session) => session.id === "sess-read")).toMatchObject({
      unread: true,
      activityAt: Math.floor(new Date("2030-01-01T00:00:00.000Z").getTime() / 1000),
      lastSeenActivityAt: new Date("2029-01-01T00:00:00.000Z"),
    });

    await repo.markSessionRead("sess-read");
    sessions = await repo.listSessions();
    expect(sessions.find((session) => session.id === "sess-read")).toMatchObject({
      unread: false,
      lastSeenActivityAt: new Date("2030-01-01T00:00:00.000Z"),
    });
  });

  describe("countUnreadAgentMessages", () => {
    beforeEach(async () => {
      rs.useFakeTimers();
      rs.setSystemTime(new Date("2029-01-01T00:00:00.000Z"));
      await repo.createSession("chat", "Chat");
      rs.setSystemTime(new Date("2029-01-01T00:00:01.000Z"));
    });

    it("counts each agent message since the last read, and nothing else", async () => {
      await repo.addBackendMessage("chat", "turn-1", [{ type: "text", content: "On it." }]);
      await repo.addBackendMessage("chat", "turn-1", [
        { type: "task_chat", chatId: "task", title: "Task" },
      ]);
      await repo.addMessage("user-1", "chat", "user", "[]", "turn-1");
      await repo.appendTraceBlocks({
        messageId: "trace-1",
        sessionId: "chat",
        turnId: "turn-1",
        startSeq: 0,
        blocks: [{ type: "thinking", content: "private" }],
      });
      await repo.addMessage("note-1", "chat", "notification", "[]");
      await repo.addBackendMessage("other-chat", "turn-1", [{ type: "text", content: "Hi." }]);

      await expect(repo.countUnreadAgentMessages("chat", 100)).resolves.toBe(2);
    });

    it("resets on read and counts only what came after", async () => {
      await repo.addBackendMessage("chat", "turn-1", [{ type: "text", content: "One." }]);
      await repo.markSessionRead("chat");
      await expect(repo.countUnreadAgentMessages("chat", 100)).resolves.toBe(0);

      rs.setSystemTime(new Date("2029-01-01T00:00:02.000Z"));
      await repo.addBackendMessage("chat", "turn-2", [{ type: "text", content: "Two." }]);
      await expect(repo.countUnreadAgentMessages("chat", 100)).resolves.toBe(1);
    });

    it("stops counting at the cap", async () => {
      for (let index = 0; index < 5; index += 1) {
        await repo.addBackendMessage("chat", "turn-1", [{ type: "text", content: `${index}` }]);
      }
      await expect(repo.countUnreadAgentMessages("chat", 3)).resolves.toBe(3);
    });

    it("counts none for a chat without a read mark or an unknown chat", async () => {
      await repo.addBackendMessage("chat", "turn-1", [{ type: "text", content: "Hi." }]);
      await testDb.db
        .update(romeSessions)
        .set({ lastSeenActivityAt: null })
        .where(eq(romeSessions.id, "chat"));
      await expect(repo.countUnreadAgentMessages("chat", 100)).resolves.toBe(0);
      await expect(repo.countUnreadAgentMessages("missing", 100)).resolves.toBe(0);
    });
  });

  describe("archive", () => {
    it("archives and unarchives a webchat session", async () => {
      const archivedAt = new Date("2026-07-14T12:00:00.000Z");
      await repo.createSession("sess-arch", "Archive me");

      await expect(repo.getSession("sess-arch")).resolves.toMatchObject({ archivedAt: null });

      await repo.archiveSession("sess-arch", { now: archivedAt });
      await expect(repo.getSession("sess-arch")).resolves.toMatchObject({ archivedAt });

      await repo.unarchiveSession("sess-arch");
      await expect(repo.getSession("sess-arch")).resolves.toMatchObject({ archivedAt: null });
    });

    it("flags listSessions rows whose latest turn ended in an error", async () => {
      const turnEnd = (turnId: string, status: string) => ({
        type: "turn_end",
        turnId,
        status,
        durationMs: 1,
      });
      const trace = (sessionId: string, messageId: string, blocks: unknown[]) =>
        repo.appendTraceBlocks({ messageId, sessionId, turnId: messageId, startSeq: 0, blocks });
      await repo.createSession("sess-failed", "Failed");
      await repo.createSession("sess-recovered", "Recovered");
      await repo.createSession("sess-stopped", "Stopped");
      await repo.createSession("sess-running", "Running");
      await repo.createSession("sess-empty", "Empty");
      await trace("sess-failed", "trace-1", [
        { type: "error", error: "boom" },
        turnEnd("trace-1", "error"),
      ]);
      await trace("sess-recovered", "trace-1a", [turnEnd("trace-1a", "error")]);
      await trace("sess-recovered", "trace-2a", [turnEnd("trace-2a", "completed")]);
      await trace("sess-stopped", "trace-1b", [turnEnd("trace-1b", "interrupted")]);
      await trace("sess-running", "trace-1c", [turnEnd("trace-1c", "error")]);
      await trace("sess-running", "trace-2c", [{ type: "text", content: "working" }]);

      // Same-second turns: the newer trace's id sorts first, so only insertion
      // order picks the right one.
      await repo.createSession("sess-retry-ok", "Retry ok");
      await repo.createSession("sess-retry-failed", "Retry failed");
      rs.useFakeTimers({ toFake: ["Date"] });
      try {
        rs.setSystemTime(new Date("2026-10-05T12:00:00.100Z"));
        await trace("sess-retry-ok", "trace-z1", [turnEnd("trace-z1", "error")]);
        await trace("sess-retry-failed", "trace-z2", [turnEnd("trace-z2", "completed")]);
        rs.setSystemTime(new Date("2026-10-05T12:00:00.900Z"));
        await trace("sess-retry-ok", "trace-a1", [turnEnd("trace-a1", "completed")]);
        await trace("sess-retry-failed", "trace-a2", [turnEnd("trace-a2", "error")]);
      } finally {
        rs.useRealTimers();
      }

      const rows = await repo.listSessions();
      const failed = (id: string) => rows.find((row) => row.id === id)?.lastTurnFailed;
      expect(failed("sess-retry-ok")).toBe(false);
      expect(failed("sess-retry-failed")).toBe(true);
      expect(failed("sess-failed")).toBe(true);
      expect(failed("sess-recovered")).toBe(false);
      expect(failed("sess-stopped")).toBe(false);
      expect(failed("sess-running")).toBe(false);
      expect(failed("sess-empty")).toBe(false);
    });

    it("flags listSessions rows waiting on an open card or a pending approval", async () => {
      const card = JSON.stringify([
        // A card the agent waits on is a message of its own.
        { type: "pending_interaction", toolUseId: "tu-1", appId: "rome", render: {} },
      ]);
      const answer = JSON.stringify([{ type: "interaction_result", toolUseId: "tu-1" }]);
      for (const id of [
        "sess-card",
        "sess-answered",
        "sess-mention",
        "sess-approval",
        "sess-bad",
      ]) {
        await repo.createSession(id, id);
      }
      await repo.createSession("sess-approved", "Approved");
      await repo.addMessage("m-1", "sess-card", "user", "[]");
      await repo.addMessage("m-2", "sess-card", "assistant", card);
      await repo.addMessage("m-3", "sess-card", "assistant", '[{"type":"text","text":"Done"}]');
      await repo.addMessage("m-4", "sess-answered", "assistant", card);
      // The guardian's answer is an input to the session, which clears the card.
      await repo.recordUserInput("m-5", "sess-answered", answer);
      await repo.addMessage(
        "m-6",
        "sess-mention",
        "assistant",
        '[{"type":"text","text":"a \\"pending_interaction\\" part"}]',
      );
      await repo.addMessage("m-7", "sess-bad", "assistant", "not json");
      await repo.addMessage("m-8", "sess-bad", "assistant", '"plain text"');
      await repo.addMessage("m-9", "sess-bad", "assistant", '["plain text"]');
      const approvals = new ApprovalsRepository(testDb.db);
      const approval = (sessionId: string, status?: "approved") =>
        approvals.create({
          type: "action_execution",
          requestedBy: "agent",
          description: "Send the email",
          payload: { channelContext: { channel: "webchat", threadId: sessionId } },
          status,
        });
      await approval("sess-approval");
      await approval("sess-approved", "approved");
      // A pending approval outside any chat must not turn the others' false into null.
      await approvals.create({ type: "action_execution", requestedBy: "agent", description: "x" });

      const rows = await repo.listSessions();
      const waiting = (id: string) => rows.find((row) => row.id === id)?.awaitingGuardian;
      expect(waiting("sess-card")).toBe(true);
      expect(waiting("sess-answered")).toBe(false);
      expect(waiting("sess-mention")).toBe(false);
      expect(waiting("sess-approval")).toBe(true);
      expect(waiting("sess-approved")).toBe(false);
      expect(waiting("sess-bad")).toBe(false);
    });

    it("reads pending approvals once per list, not once per chat", () => {
      const sqlite = (
        testDb.db as unknown as {
          $client: {
            prepare(sql: string): { all(...values: unknown[]): Array<{ detail: string }> };
          };
        }
      ).$client;
      const query = testDb.db
        .select({ awaitingGuardian: sessionAwaitingGuardian })
        .from(romeSessions)
        .toSQL();
      const details = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
        .all(...query.params)
        .map((row) => row.detail)
        .join("\n");

      // An uncorrelated list subquery runs once; a correlated one per chat.
      expect(details).toMatch(/^LIST SUBQUERY \d+\nSCAN a$/m);
    });

    it("finds each listed session's newest trace through its session index", () => {
      const sqlite = (
        testDb.db as unknown as {
          $client: {
            prepare(sql: string): { all(...values: unknown[]): Array<{ detail: string }> };
          };
        }
      ).$client;
      const query = testDb.db
        .select({ lastTurnFailed: sessionLastTurnFailed })
        .from(romeSessions)
        .toSQL();
      const details = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
        .all(...query.params)
        .map((row) => row.detail)
        .join("\n");

      expect(details).toContain("idx_rome_agent_messages_session_trace");
      expect(details).not.toContain("idx_rome_agent_messages_role_created_at");
    });

    it("exposes archivedAt in listSessions rows", async () => {
      const archivedAt = new Date("2026-07-14T12:00:00.000Z");
      await repo.createSession("sess-arch", "Archive me");
      await repo.archiveSession("sess-arch", { now: archivedAt });

      const rows = await repo.listSessions("all");
      expect(rows.find((s) => s.id === "sess-arch")).toMatchObject({ archivedAt });
    });

    it("filters listSessions by archive status", async () => {
      await repo.createSession("sess-active", "Active chat");
      await repo.createSession("sess-archived", "Archived chat");
      await repo.archiveSession("sess-archived");

      const active = await repo.listSessions("active");
      expect(active.map((s) => s.id).sort()).toEqual(["sess-active"]);

      const archived = await repo.listSessions("archived");
      expect(archived.map((s) => s.id).sort()).toEqual(["sess-archived"]);

      const all = await repo.listSessions("all");
      expect(all.map((s) => s.id).sort()).toEqual(["sess-active", "sess-archived"]);

      // Default is "active".
      const byDefault = await repo.listSessions();
      expect(byDefault.map((s) => s.id).sort()).toEqual(["sess-active"]);
    });

    it("does not archive non-webchat session types", async () => {
      await repo.ensureRomeSession({
        id: "sess-channel",
        type: "channel",
        name: "Channel session",
        agentName: null,
      });

      await repo.archiveSession("sess-channel");
      await expect(repo.getSession("sess-channel")).resolves.toMatchObject({ archivedAt: null });

      // And it never appears in the sidebar listing regardless of status.
      const all = await repo.listSessions("all");
      expect(all.find((s) => s.id === "sess-channel")).toBeUndefined();
    });
  });

  describe("pin", () => {
    it("pins and unpins a webchat session on the server", async () => {
      const pinnedAt = new Date("2026-07-24T12:00:00.000Z");
      await repo.createSession("sess-pin", "Pin me");

      await expect(repo.getSession("sess-pin")).resolves.toMatchObject({ pinnedAt: null });

      await repo.pinSession("sess-pin", { now: pinnedAt });
      await expect(repo.getSession("sess-pin")).resolves.toMatchObject({ pinnedAt });
      expect(
        (await repo.listSessions()).find((session) => session.id === "sess-pin"),
      ).toMatchObject({ pinnedAt });

      await repo.unpinSession("sess-pin");
      await expect(repo.getSession("sess-pin")).resolves.toMatchObject({ pinnedAt: null });
    });

    it("does not pin non-webchat session types", async () => {
      await repo.ensureRomeSession({
        id: "sess-channel-pin",
        type: "channel",
        name: "Channel session",
        agentName: null,
      });

      await repo.pinSession("sess-channel-pin");
      await expect(repo.getSession("sess-channel-pin")).resolves.toMatchObject({ pinnedAt: null });
    });
  });

  it("does not advance chat activity for trace-only writes", async () => {
    rs.useFakeTimers();
    rs.setSystemTime(new Date("2029-01-01T00:00:00.000Z"));
    await repo.createSession("sess-trace", "Trace Chat");

    rs.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    await repo.addMessage("trace-only", "sess-trace", "trace", "[]");

    await expect(repo.getSession("sess-trace")).resolves.toMatchObject({
      activityAt: new Date("2029-01-01T00:00:00.000Z"),
      lastSeenActivityAt: new Date("2029-01-01T00:00:00.000Z"),
    });
  });

  it("stores and retrieves a selected project name and path", async () => {
    await repo.createSession("sess-3", "Chat C");
    await repo.updateSessionProject("sess-3", "content", "landingpage/content");

    await expect(repo.getSession("sess-3")).resolves.toMatchObject({
      id: "sess-3",
      projectName: "content",
      projectPath: "landingpage/content",
    });
  });

  it("stores an initial project name when creating a session", async () => {
    await repo.createSession(
      "sess-project",
      "Chat Project",
      undefined,
      "content",
      null,
      "alpha/content",
    );

    await expect(repo.getSession("sess-project")).resolves.toMatchObject({
      id: "sess-project",
      projectName: "content",
      projectPath: "alpha/content",
    });
  });

  it("updates persisted message content", async () => {
    await repo.createSession("sess-4", "Chat D");
    await repo.addMessage(
      "msg-2",
      "sess-4",
      "trace",
      JSON.stringify([{ type: "thinking", content: "partial" }]),
    );

    const updatedContent = JSON.stringify([
      { type: "thinking", content: "partial" },
      { type: "result", content: "done" },
    ]);

    await repo.updateMessageContent("msg-2", updatedContent);

    // getMessages returns empty content for trace messages (lazy loading)
    await expect(repo.getMessages("sess-4")).resolves.toEqual([
      expect.objectContaining({
        id: "msg-2",
        role: "trace",
        content: "[]",
      }),
    ]);

    // getMessageContent returns the full content
    await expect(repo.getMessageContent("msg-2")).resolves.toEqual(updatedContent);
  });

  it("updates trace accounting columns when persisted trace content changes", async () => {
    await repo.createSession("sess-accounting-update", "Accounting Update");
    await repo.addMessage("msg-accounting-update", "sess-accounting-update", "trace", "[]");

    await repo.updateMessageContent(
      "msg-accounting-update",
      JSON.stringify([
        {
          type: "result",
          content: "done",
          accounting: {
            provider: "openai",
            model: "gpt-5.4",
            usage: {
              cacheReadTokens: 2,
              cacheWriteTokens: 3,
              inputTokens: 11,
              outputTokens: 5,
            },
            costUsd: 0.12,
          },
        },
      ]),
    );

    await expect(
      repo.getProjectUsageTotals("default", {
        monthStart: new Date("2000-01-01T00:00:00.000Z"),
      }),
    ).resolves.toMatchObject({
      monthCostUsd: 0.12,
      totalCostUsd: 0.12,
      totalTokens: 21,
    });
  });

  it("getMessageContent returns null for non-existent message", async () => {
    await expect(repo.getMessageContent("does-not-exist")).resolves.toBeNull();
  });

  describe("appendTraceBlocks", () => {
    const resultBlock = {
      type: "result",
      content: "done",
      accounting: {
        provider: "openai",
        model: "gpt-5.4",
        usage: { cacheReadTokens: 2, cacheWriteTokens: 3, inputTokens: 11, outputTokens: 5 },
        costUsd: 0.12,
      },
    };

    it("appends tail batches and serves the merged trace from every read path", async () => {
      await repo.createSession("sess-append", "Append");
      const blocks = [
        { type: "thinking", content: "hmm" },
        { type: "tool_use", id: "tu-1", tool: "some_tool", input: {} },
        { type: "tool_result", toolUseId: "tu-1", tool: "some_tool", output: {} },
        resultBlock,
      ];

      // Two batches, the way persistTrace appends as events arrive.
      await repo.appendTraceBlocks({
        messageId: "msg-append",
        sessionId: "sess-append",
        turnId: "turn-append",
        startSeq: 0,
        blocks: blocks.slice(0, 2),
      });
      await repo.appendTraceBlocks({
        messageId: "msg-append",
        sessionId: "sess-append",
        turnId: "turn-append",
        startSeq: 2,
        blocks: blocks.slice(2),
      });

      const expected = JSON.stringify(blocks);
      await expect(repo.getMessageContent("msg-append")).resolves.toEqual(expected);
      await expect(repo.getTraceContents("sess-append")).resolves.toEqual([
        { id: "msg-append", content: expected },
      ]);
      await expect(repo.getTraceContentByTurn("sess-append", "turn-append")).resolves.toEqual({
        id: "msg-append",
        content: expected,
      });

      // Exactly one stub trace message row, lazy '[]' in the listing.
      await expect(repo.getMessages("sess-append")).resolves.toEqual([
        expect.objectContaining({
          id: "msg-append",
          role: "trace",
          turnId: "turn-append",
          content: "[]",
        }),
      ]);
    });

    it("stores each system prompt once and gives every read the whole block back", async () => {
      await repo.createSession("sess-prompt", "Prompt");
      const prompt = "You are Rome. ".repeat(1000);
      const init = (n: number) => ({
        type: "session_init",
        sessionId: `agent-${n}`,
        systemPrompt: prompt,
        userPrompt: `question ${n}`,
      });
      for (const n of [1, 2]) {
        await repo.appendTraceBlocks({
          messageId: `msg-prompt-${n}`,
          sessionId: "sess-prompt",
          turnId: `turn-prompt-${n}`,
          startSeq: 0,
          blocks: [init(n), resultBlock],
        });
      }

      // One stored prompt, and blocks that only name it.
      const prompts = testDb.db.all<{ hash: string; content: string }>(
        sql`SELECT hash, content FROM rome_system_prompts`,
      );
      expect(prompts).toEqual([{ hash: expect.any(String), content: prompt }]);
      const stored = testDb.db.all<{ content: string; ref: string | null }>(sql`
        SELECT content, system_prompt_ref AS ref FROM rome_agent_trace_blocks
        WHERE session_id = 'sess-prompt' AND seq = 0 ORDER BY message_id`);
      expect(stored).toHaveLength(2);
      for (const row of stored) {
        expect(row.content).not.toContain("You are Rome.");
        expect(row.ref).toBe(prompts[0]?.hash);
      }

      // Every read sees the block as it was written.
      const whole = (n: number) => [init(n), resultBlock];
      const contents = await repo.getTraceContents("sess-prompt");
      expect(contents.map((trace) => JSON.parse(trace.content))).toEqual([whole(1), whole(2)]);
      expect(JSON.parse((await repo.getMessageContent("msg-prompt-1"))!)).toEqual(whole(1));
      const [byTurn] = await repo.getTraceContentsByTurns([
        { sessionId: "sess-prompt", turnId: "turn-prompt-2" },
      ]);
      expect(JSON.parse(byTurn!.content)).toEqual(whole(2));
    });

    it("forgets a stored system prompt once no chat's blocks name it", async () => {
      const prompt = "You are Rome, for two chats.";
      for (const id of ["sess-shared-a", "sess-shared-b"]) {
        await repo.createSession(id, id);
        await repo.appendTraceBlocks({
          messageId: `msg-${id}`,
          sessionId: id,
          turnId: `turn-${id}`,
          startSeq: 0,
          blocks: [{ type: "session_init", sessionId: id, systemPrompt: prompt }, resultBlock],
        });
      }
      const stored = () =>
        testDb.db.all<{ content: string }>(sql`SELECT content FROM rome_system_prompts`).length;

      await repo.deleteSession("sess-shared-a");
      expect(stored()).toBe(1);
      expect(JSON.parse((await repo.getMessageContent("msg-sess-shared-b"))!)[0]).toMatchObject({
        systemPrompt: prompt,
      });

      await repo.deleteSession("sess-shared-b");
      expect(stored()).toBe(0);
    });

    it("updates accounting columns when the terminal block arrives in a later batch", async () => {
      await repo.createSession("sess-append-accounting", "Append Accounting");
      await repo.appendTraceBlocks({
        messageId: "msg-append-accounting",
        sessionId: "sess-append-accounting",
        turnId: "turn-1",
        startSeq: 0,
        blocks: [{ type: "thinking", content: "no accounting yet" }],
      });
      await repo.appendTraceBlocks({
        messageId: "msg-append-accounting",
        sessionId: "sess-append-accounting",
        turnId: "turn-1",
        startSeq: 1,
        blocks: [resultBlock],
      });

      await expect(
        repo.getProjectUsageTotals("default", {
          monthStart: new Date("2000-01-01T00:00:00.000Z"),
        }),
      ).resolves.toMatchObject({
        monthCostUsd: 0.12,
        totalCostUsd: 0.12,
        totalTokens: 21,
      });
    });

    it("leaves legacy full-content traces untouched on every read path", async () => {
      await repo.createSession("sess-legacy-trace", "Legacy Trace");
      const legacyContent = JSON.stringify([{ type: "thinking", content: "legacy" }]);
      await repo.addMessage("msg-legacy-trace", "sess-legacy-trace", "trace", legacyContent, "t-1");

      await expect(repo.getMessageContent("msg-legacy-trace")).resolves.toEqual(legacyContent);
      await expect(repo.getTraceContents("sess-legacy-trace")).resolves.toEqual([
        { id: "msg-legacy-trace", content: legacyContent },
      ]);
      await expect(repo.getTraceContentByTurn("sess-legacy-trace", "t-1")).resolves.toEqual({
        id: "msg-legacy-trace",
        content: legacyContent,
      });
    });

    it("loads multiple session and turn trace pairs in one batch", async () => {
      await repo.createSession("sess-batch-a", "Batch A");
      await repo.createSession("sess-batch-b", "Batch B");
      await repo.appendTraceBlocks({
        messageId: "msg-batch-a",
        sessionId: "sess-batch-a",
        turnId: "turn-batch-a",
        startSeq: 0,
        blocks: [{ type: "thinking", content: "a" }, resultBlock],
      });
      await repo.appendTraceBlocks({
        messageId: "msg-batch-b",
        sessionId: "sess-batch-b",
        turnId: "turn-batch-b",
        startSeq: 0,
        blocks: [{ type: "thinking", content: "b" }, resultBlock],
      });
      await repo.appendTraceBlocks({
        messageId: "msg-batch-cross-pair",
        sessionId: "sess-batch-a",
        turnId: "turn-batch-b",
        startSeq: 0,
        blocks: [{ type: "thinking", content: "cross pair" }, resultBlock],
      });

      await expect(
        repo.getTraceContentsByTurns([
          { sessionId: "sess-batch-a", turnId: "turn-batch-a" },
          { sessionId: "sess-batch-b", turnId: "turn-batch-b" },
          { sessionId: "sess-batch-a", turnId: "turn-batch-a" },
        ]),
      ).resolves.toEqual([
        {
          id: "msg-batch-a",
          sessionId: "sess-batch-a",
          turnId: "turn-batch-a",
          content: JSON.stringify([{ type: "thinking", content: "a" }, resultBlock]),
        },
        {
          id: "msg-batch-b",
          sessionId: "sess-batch-b",
          turnId: "turn-batch-b",
          content: JSON.stringify([{ type: "thinking", content: "b" }, resultBlock]),
        },
      ]);
      await expect(repo.getTraceContentsByTurns([])).resolves.toEqual([]);
    });

    it("serves a stored summary instead of the blocks until a block is written", async () => {
      await repo.createSession("sess-summary", "Summary");
      const append = (startSeq: number, blocks: unknown[]) =>
        repo.appendTraceBlocks({
          messageId: "msg-summary",
          sessionId: "sess-summary",
          turnId: "turn-summary",
          startSeq,
          blocks,
        });
      const read = { messageIds: ["msg-summary"], storedSummaryVersion: 1 };
      const turn = { sessionId: "sess-summary", turnId: "turn-summary" };
      await append(0, [{ type: "thinking", content: "hmm" }, resultBlock]);
      const merged = JSON.stringify([{ type: "thinking", content: "hmm" }, resultBlock]);

      // Before anything is stored, a read returns the blocks and how many there were.
      await expect(repo.getTraceContents("sess-summary", read)).resolves.toEqual([
        { id: "msg-summary", content: merged, blockCount: 2 },
      ]);

      await repo.storeTraceSummary("msg-summary", '{"totalSteps":7}', 2, 1);
      await expect(repo.getTraceContents("sess-summary", read)).resolves.toEqual([
        { id: "msg-summary", content: "[]", summary: '{"totalSteps":7}' },
      ]);
      await expect(
        repo.getTraceContentsByTurns([turn], { storedSummaryVersion: 1 }),
      ).resolves.toEqual([
        { ...turn, id: "msg-summary", content: "[]", summary: '{"totalSteps":7}' },
      ]);
      // Reads that did not ask for summaries see the blocks as before.
      await expect(repo.getTraceContents("sess-summary")).resolves.toEqual([
        { id: "msg-summary", content: merged },
      ]);
      // A summary stored by another version counts as none: the blocks come back.
      await expect(
        repo.getTraceContents("sess-summary", { ...read, storedSummaryVersion: 2 }),
      ).resolves.toEqual([{ id: "msg-summary", content: merged, blockCount: 2 }]);

      // A block written afterwards clears the summary, and one made from the
      // blocks read before that block is not kept.
      await append(2, [{ type: "text", content: "more" }]);
      await repo.storeTraceSummary("msg-summary", '{"totalSteps":7}', 2, 1);
      await expect(repo.getTraceContents("sess-summary", read)).resolves.toEqual([
        expect.objectContaining({ id: "msg-summary", blockCount: 3 }),
      ]);
    });

    it("rejects a replayed seq atomically without double-counting accounting", async () => {
      await repo.createSession("sess-replay", "Replay");
      await repo.appendTraceBlocks({
        messageId: "msg-replay",
        sessionId: "sess-replay",
        turnId: "turn-replay",
        startSeq: 0,
        blocks: [resultBlock],
      });

      // Same startSeq again — the (message_id, seq) PK must refuse it and the
      // transaction must roll back the accounting bump alongside the insert.
      await expect(
        repo.appendTraceBlocks({
          messageId: "msg-replay",
          sessionId: "sess-replay",
          turnId: "turn-replay",
          startSeq: 0,
          blocks: [resultBlock],
        }),
      ).rejects.toThrow();

      await expect(repo.getMessageContent("msg-replay")).resolves.toEqual(
        JSON.stringify([resultBlock]),
      );
      await expect(
        repo.getProjectUsageTotals("default", {
          monthStart: new Date("2000-01-01T00:00:00.000Z"),
        }),
      ).resolves.toMatchObject({ totalCostUsd: 0.12, totalTokens: 21 });
    });

    it("is a no-op for an empty batch", async () => {
      await repo.createSession("sess-empty-batch", "Empty Batch");
      await repo.appendTraceBlocks({
        messageId: "msg-empty-batch",
        sessionId: "sess-empty-batch",
        turnId: "turn-empty",
        startSeq: 0,
        blocks: [],
      });
      await expect(repo.getMessages("sess-empty-batch")).resolves.toEqual([]);
    });

    it("deleteSession and deleteMessagesBySession remove trace block rows", async () => {
      const countBlocks = async (sessionId: string) => {
        const rows = await testDb.db
          .select({ count: sql<number>`count(*)`.mapWith(Number) })
          .from(romeAgentTraceBlocks)
          .where(eq(romeAgentTraceBlocks.sessionId, sessionId));
        return rows[0]?.count ?? 0;
      };

      await repo.createSession("sess-del-blocks", "Delete Blocks");
      await repo.appendTraceBlocks({
        messageId: "msg-del-blocks",
        sessionId: "sess-del-blocks",
        turnId: "turn-del",
        startSeq: 0,
        blocks: [{ type: "thinking", content: "x" }],
      });
      await expect(countBlocks("sess-del-blocks")).resolves.toBe(1);
      await repo.deleteMessagesBySession("sess-del-blocks");
      await expect(countBlocks("sess-del-blocks")).resolves.toBe(0);
      await expect(repo.getMessages("sess-del-blocks")).resolves.toEqual([]);

      await repo.createSession("sess-del-session", "Delete Session");
      await repo.appendTraceBlocks({
        messageId: "msg-del-session",
        sessionId: "sess-del-session",
        turnId: "turn-del-2",
        startSeq: 0,
        blocks: [{ type: "thinking", content: "y" }],
      });
      await expect(countBlocks("sess-del-session")).resolves.toBe(1);
      await repo.deleteSession("sess-del-session");
      await expect(countBlocks("sess-del-session")).resolves.toBe(0);
    });
  });

  it.each([
    ["2026-10-18T12:00:00Z", ["u1", "t1", "u2", "t2"]],
    ["2026-10-18T12:00:01Z", ["u1", "u2", "t1", "t2"]],
  ] as const)("orders interleaved traces at %s", async (traceAt, expected) => {
    rs.useFakeTimers({ toFake: ["Date"] });
    rs.setSystemTime(new Date("2026-10-18T12:00:00Z"));
    await repo.createSession("sess-order", "Chat Order");
    await repo.addMessage("u1", "sess-order", "user", "[]", "turn-A");
    await repo.addMessage("u2", "sess-order", "user", "[]", "turn-B");

    rs.setSystemTime(new Date(traceAt));
    await repo.addMessage("t1", "sess-order", "trace", "[]", "turn-A");
    await repo.addMessage("t2", "sess-order", "trace", "[]", "turn-B");

    const messages = await repo.getMessages("sess-order");
    expect(messages.map((m) => m.id)).toEqual(expected);
  });

  it("stores a turn recap message where it was said, even when its turn is older", async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await repo.createSession("sess-recap-order", "Recap Order");

    await repo.addMessage("a-user", "sess-recap-order", "user", "[]", "turn-A");
    await sleep(2);
    await repo.addMessage("a-assistant", "sess-recap-order", "assistant", "[]", "turn-A");
    await sleep(2);
    await repo.addMessage("b-user", "sess-recap-order", "user", "[]", "turn-B");
    await sleep(2);
    await repo.addMessage("b-assistant", "sess-recap-order", "assistant", "[]", "turn-B");
    await sleep(2);
    const recap = await repo.addTurnRecapMessage({
      sessionId: "sess-recap-order",
      turnId: "turn-A",
      content: "The first turn was summarized after turn B already existed.",
    });

    const messages = await repo.getMessages("sess-recap-order");
    expect(messages.map((m) => m.id)).toEqual([
      "a-user",
      "a-assistant",
      "b-user",
      "b-assistant",
      recap.id,
    ]);
    expect(JSON.parse(recap.content)).toEqual([
      {
        type: "turn_recap",
        turnId: "turn-A",
        content: "The first turn was summarized after turn B already existed.",
      },
    ]);
  });

  it("allows multiple turn recap messages for the same turn and emits inserts", async () => {
    await repo.createSession("sess-recap-multiple", "Recap Multiple");
    await repo.addMessage("anchor", "sess-recap-multiple", "user", "[]", "turn-1");
    const inserted: string[] = [];
    const unsubscribe = repo.onMessageInserted((message) => inserted.push(message.id));

    const first = await repo.addTurnRecapMessage({
      sessionId: "sess-recap-multiple",
      turnId: "turn-1",
      content: "First recap",
    });
    const second = await repo.addTurnRecapMessage({
      sessionId: "sess-recap-multiple",
      turnId: "turn-1",
      content: "Second recap",
      audioUrl: "/api/projects/asset/audio.mp3?path=projects/default/.rome/recaps/turn-1/audio.mp3",
      audioMimeType: "audio/mpeg",
      audioDurationMs: 7400,
    });
    unsubscribe();

    expect(first.id).not.toBe(second.id);
    expect(inserted).toEqual([first.id, second.id]);
    await expect(repo.getMessages("sess-recap-multiple")).resolves.toEqual([
      expect.objectContaining({ id: "anchor" }),
      expect.objectContaining({ id: first.id }),
      expect.objectContaining({ id: second.id }),
    ]);
  });

  it("rejects recap audio URLs outside the project asset route and logical root", () => {
    const valid = "/projects/asset?path=projects/demo/.rome/recaps/turn-1/audio.mp3";
    expect(validateTurnRecapAudioUrl(valid)).toBe(valid);

    for (const url of [
      "https://example.com/audio.mp3",
      "//example.com/audio.mp3",
      "/projects/asset?path=/etc/passwd",
      "/projects/asset?path=projects/demo/../secret.mp3",
      "/projects/asset",
      "/projects/asset/foo/bar?path=projects/demo/audio.mp3",
      "/projects/asset/foo%2Fbar?path=projects/demo/audio.mp3",
      "/api/projects/asset/foo/bar?path=projects/demo/audio.mp3",
      "/memory/asset?path=projects/demo/audio.mp3",
      "/projects/asset?path=memory/demo/audio.mp3",
      "/projects/asset?path=projects\\demo\\audio.mp3",
    ]) {
      expect(() => validateTurnRecapAudioUrl(url)).toThrow();
    }
  });

  it("treats messages with null turnId as singleton groups (legacy rows)", async () => {
    rs.useFakeTimers({ toFake: ["Date"] });
    rs.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    await repo.createSession("sess-legacy", "Chat Legacy");

    await repo.addMessage("first", "sess-legacy", "user", "[]");
    // A chat's messages are said to the second.
    rs.setSystemTime(new Date("2030-01-01T00:00:01.000Z"));
    await repo.addMessage("second", "sess-legacy", "trace", "[]");

    const messages = await repo.getMessages("sess-legacy");
    expect(messages.map((m) => m.id)).toEqual(["first", "second"]);
  });

  it("gets messages for multiple sessions while preserving per-session turn order", async () => {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await repo.createSession("sess-batch-a", "Batch A");
    await repo.createSession("sess-batch-b", "Batch B");

    await repo.addMessage("a-user", "sess-batch-a", "user", "[]", "turn-A");
    await sleep(2);
    await repo.addMessage("b-user", "sess-batch-b", "user", "[]", "turn-B");
    await sleep(2);
    await repo.addMessage("a-trace", "sess-batch-a", "trace", '[{"type":"thinking"}]', "turn-A");
    await sleep(2);
    await repo.addMessage("b-assistant", "sess-batch-b", "assistant", "[]", "turn-B");

    const messages = await repo.getMessagesBatch(["sess-batch-a", "sess-batch-b"]);
    const bySession = new Map<string, string[]>();
    for (const message of messages) {
      bySession.set(message.sessionId, [...(bySession.get(message.sessionId) ?? []), message.id]);
    }

    expect(bySession.get("sess-batch-a")).toEqual(["a-user", "a-trace"]);
    expect(bySession.get("sess-batch-b")).toEqual(["b-user", "b-assistant"]);
    expect(messages.find((message) => message.id === "a-trace")?.content).toBe("[]");
  });

  it("aggregates project usage totals from trace accounting columns", async () => {
    const monthStart = new Date("2030-02-01T00:00:00.000Z");
    const beforeMonth = new Date("2030-01-31T23:00:00.000Z");
    const inMonth = new Date("2030-02-02T12:00:00.000Z");
    const belowThreshold = new Date("2030-01-01T00:00:00.000Z");
    const localDate = (date: Date) =>
      [
        date.getFullYear(),
        String(date.getMonth() + 1).padStart(2, "0"),
        String(date.getDate()).padStart(2, "0"),
      ].join("-");

    await repo.createSession("sess-usage-a", "Usage A", undefined, "alpha", null, "alpha");
    await repo.createSession("sess-usage-b", "Usage B", undefined, "alpha", null, "alpha");
    await repo.createSession("sess-usage-other", "Usage Other", undefined, "other", null, "other");
    await repo.addMessage(
      "trace-before-month",
      "sess-usage-a",
      "trace",
      JSON.stringify([
        {
          type: "result",
          content: "done",
          accounting: {
            provider: "openai",
            model: "gpt-5.4",
            usage: {
              cacheReadTokens: 3,
              cacheWriteTokens: 4,
              inputTokens: 10,
              outputTokens: 5,
            },
            costUsd: 0.1,
          },
        },
      ]),
    );
    await repo.addMessage(
      "trace-in-month",
      "sess-usage-b",
      "trace",
      JSON.stringify([
        {
          type: "result",
          content: "done",
          accounting: {
            provider: "openai",
            model: "gpt-5.4",
            usage: {
              cacheReadTokens: 1,
              cacheWriteTokens: 2,
              inputTokens: 20,
              outputTokens: 7,
            },
            costUsd: 0.2,
          },
        },
        {
          type: "error",
          error: "failed",
          accounting: {
            provider: "openai",
            model: "gpt-5.4",
            usage: {
              cacheReadTokens: 0,
              cacheWriteTokens: 1,
              inputTokens: 2,
              outputTokens: 3,
            },
            costUsd: 0.03,
          },
        },
      ]),
    );
    await repo.addMessage(
      "trace-below-threshold",
      "sess-usage-b",
      "trace",
      JSON.stringify([
        {
          type: "result",
          content: "old",
          accounting: {
            provider: "openai",
            model: "gpt-5.4",
            usage: {
              cacheReadTokens: 1,
              cacheWriteTokens: 1,
              inputTokens: 1,
              outputTokens: 1,
            },
            costUsd: 0.01,
          },
        },
      ]),
    );
    await repo.addMessage(
      "trace-other-project",
      "sess-usage-other",
      "trace",
      JSON.stringify([
        {
          type: "result",
          content: "other",
          accounting: {
            provider: "openai",
            model: "gpt-5.4",
            usage: {
              cacheReadTokens: 100,
              cacheWriteTokens: 100,
              inputTokens: 100,
              outputTokens: 100,
            },
            costUsd: 9,
          },
        },
      ]),
    );

    for (const [id, createdAt] of [
      ["trace-before-month", beforeMonth],
      ["trace-in-month", inMonth],
      ["trace-below-threshold", belowThreshold],
      ["trace-other-project", inMonth],
    ] as const) {
      await testDb.db
        .update(romeAgentMessages)
        .set({ createdAt })
        .where(eq(romeAgentMessages.id, id));
    }

    const totals = await repo.getProjectUsageTotals("alpha", {
      dayStart: new Date("2030-01-15T00:00:00.000Z"),
      monthStart,
    });

    expect(totals.totalTokens).toBe(62);
    expect(totals.totalInputTokens).toBe(33);
    expect(totals.totalCacheReadTokens).toBe(5);
    expect(totals.totalCacheWriteTokens).toBe(8);
    expect(totals.totalCostUsd).toBeCloseTo(0.34);
    expect(totals.monthCostUsd).toBeCloseTo(0.23);
    expect(totals.monthTokens).toBe(36);
    expect(totals.days).toEqual([
      {
        cacheReadTokens: 3,
        cacheWriteTokens: 4,
        costUsd: 0.1,
        date: localDate(beforeMonth),
        inputTokens: 10,
        outputTokens: 5,
      },
      {
        cacheReadTokens: 1,
        cacheWriteTokens: 3,
        costUsd: 0.23,
        date: localDate(inMonth),
        inputTokens: 22,
        outputTokens: 10,
      },
    ]);
  });

  it("returns zero usage totals for empty projects", async () => {
    await expect(
      repo.getProjectUsageTotals("missing", {
        dayStart: new Date("2030-01-01T00:00:00.000Z"),
        monthStart: new Date("2030-01-01T00:00:00.000Z"),
      }),
    ).resolves.toEqual({
      days: [],
      providerDays: [],
      providerTotals: [],
      monthCostUsd: 0,
      monthTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
      totalCostUsd: 0,
      totalInputTokens: 0,
      totalTokens: 0,
    });
  });

  it("aggregates usage totals across all sessions including null project paths", async () => {
    const monthStart = new Date("2030-02-01T00:00:00.000Z");
    const dayStart = new Date("2030-02-02T00:00:00.000Z");
    const dayEnd = new Date("2030-02-03T00:00:00.000Z");
    const traceContent = (inputTokens: number, costUsd: number) =>
      JSON.stringify([
        {
          type: "result",
          content: "done",
          accounting: {
            provider: "openai",
            model: "gpt-5.4",
            usage: {
              cacheReadTokens: 1,
              cacheWriteTokens: 2,
              inputTokens,
              outputTokens: 3,
            },
            costUsd,
          },
        },
      ]);

    await repo.createSession("sess-alpha-total", "Alpha", undefined, "alpha", null, "alpha");
    await repo.createSession("sess-null-total", "Legacy", undefined, "legacy", null, null);
    await repo.createSession("sess-other-total", "Other", undefined, "other", null, "other");
    await repo.addMessage("trace-alpha-total", "sess-alpha-total", "trace", traceContent(10, 0.1));
    await repo.addMessage("trace-null-total", "sess-null-total", "trace", traceContent(20, 0.2));
    await repo.addMessage("trace-other-total", "sess-other-total", "trace", traceContent(30, 0.3));

    for (const id of ["trace-alpha-total", "trace-null-total", "trace-other-total"]) {
      await testDb.db
        .update(romeAgentMessages)
        .set({ createdAt: new Date("2030-02-02T12:00:00.000Z") })
        .where(eq(romeAgentMessages.id, id));
    }

    const totals = await repo.getUsageTotals({
      dayRanges: [{ date: "2030-02-02", start: dayStart, end: dayEnd }],
      monthStart,
    });

    expect(totals.totalInputTokens).toBe(60);
    expect(totals.totalCacheReadTokens).toBe(3);
    expect(totals.totalCacheWriteTokens).toBe(6);
    expect(totals.totalTokens).toBe(78);
    expect(totals.totalCostUsd).toBeCloseTo(0.6);
    expect(totals.monthCostUsd).toBeCloseTo(0.6);
    expect(totals.monthTokens).toBe(78);
    expect(totals.days).toHaveLength(1);
    expect(totals.days[0]).toMatchObject({
      cacheReadTokens: 3,
      cacheWriteTokens: 6,
      date: "2030-02-02",
      inputTokens: 60,
      outputTokens: 9,
    });
    expect(totals.days[0]?.costUsd).toBeCloseTo(0.6);
  });

  it("splits usage totals by the provider each terminal block reports", async () => {
    const monthStart = new Date("2030-03-01T00:00:00.000Z");
    const dayStart = new Date("2030-03-05T00:00:00.000Z");
    const dayEnd = new Date("2030-03-06T00:00:00.000Z");
    const terminalBlock = (
      type: "result" | "error",
      provider: string | undefined,
      inputTokens: number,
      costUsd: number,
    ) => ({
      type,
      content: "done",
      accounting: {
        ...(provider ? { provider } : {}),
        model: "model",
        usage: { cacheReadTokens: 1, cacheWriteTokens: 2, inputTokens, outputTokens: 3 },
        costUsd,
      },
    });

    await repo.createSession("sess-split", "Split", undefined, "alpha", null, "alpha");
    await repo.createSession("sess-split-other", "Other", undefined, "other", null, "other");
    // A turn that failed on Codex and finished on Claude, stored inline.
    await repo.addMessage(
      "trace-split-inline",
      "sess-split",
      "trace",
      JSON.stringify([
        { type: "text", content: "no accounting" },
        terminalBlock("error", "openai", 10, 0.1),
        terminalBlock("result", "anthropic", 20, 0.2),
      ]),
    );
    await repo.appendTraceBlocks({
      messageId: "trace-split-blocks",
      sessionId: "sess-split",
      turnId: "turn-split-blocks",
      startSeq: 0,
      blocks: [
        { type: "text", content: "no accounting" },
        terminalBlock("result", "anthropic", 40, 0.4),
        terminalBlock("result", undefined, 50, 0.5),
      ],
    });
    await repo.addMessage(
      "trace-split-other",
      "sess-split-other",
      "trace",
      JSON.stringify([terminalBlock("result", "openai", 1000, 10)]),
    );

    for (const [id, createdAt] of [
      ["trace-split-inline", new Date("2030-02-20T12:00:00.000Z")],
      ["trace-split-blocks", new Date("2030-03-05T12:00:00.000Z")],
      ["trace-split-other", new Date("2030-03-05T12:00:00.000Z")],
    ] as const) {
      await testDb.db
        .update(romeAgentMessages)
        .set({ createdAt })
        .where(eq(romeAgentMessages.id, id));
    }

    const totals = await repo.getProjectUsageTotals("alpha", {
      dayRanges: [{ date: "2030-03-05", start: dayStart, end: dayEnd }],
      monthStart,
    });

    const amounts = (inputTokens: number, costUsd: number) => ({
      cacheReadTokens: expect.any(Number),
      cacheWriteTokens: expect.any(Number),
      costUsd: expect.closeTo(costUsd),
      inputTokens,
      outputTokens: expect.any(Number),
    });
    const none = {
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    };
    expect(totals.providerTotals).toEqual([
      { provider: "anthropic", total: amounts(60, 0.6), month: amounts(40, 0.4) },
      { provider: "openai", total: amounts(10, 0.1), month: none },
      { provider: "unknown", total: amounts(50, 0.5), month: amounts(50, 0.5) },
    ]);
    expect(totals.providerDays).toEqual([
      { date: "2030-03-05", provider: "anthropic", ...amounts(40, 0.4) },
      { date: "2030-03-05", provider: "unknown", ...amounts(50, 0.5) },
    ]);

    // The split reconciles with the trace rows' stored accounting.
    const sum = (key: "inputTokens" | "costUsd") =>
      totals.providerTotals.reduce((acc, row) => acc + row.total[key], 0);
    expect(sum("inputTokens")).toBe(totals.totalInputTokens);
    expect(sum("costUsd")).toBeCloseTo(totals.totalCostUsd);
  });

  // Parsing the terminal blocks is most of what the Projects page waits for.
  it("reads the terminal blocks once for the totals, the month and the days", async () => {
    const client = (testDb.db as unknown as { $client: { prepare(sql: string): unknown } }).$client;
    const prepare = client.prepare.bind(client);
    const statements: string[] = [];
    client.prepare = (text: string) => {
      statements.push(text);
      return prepare(text);
    };
    try {
      await repo.getUsageTotals({
        dayRanges: [{ date: "2030-03-05", start: new Date(0), end: new Date(86_400_000) }],
        monthStart: new Date(0),
      });
    } finally {
      client.prepare = prepare;
    }

    expect(statements.filter((text) => text.includes("rome_agent_trace_blocks"))).toHaveLength(1);
  });

  describe("turn feedback", () => {
    beforeEach(async () => {
      await repo.createSession("sess-fb", "Feedback Session");
    });

    it("returns null when no feedback exists", async () => {
      await expect(repo.getTurnFeedback("sess-fb", "turn-1")).resolves.toBeNull();
    });

    it("inserts and reads back feedback", async () => {
      const stored = await repo.insertTurnFeedback("sess-fb", "turn-1", "negative", "wrong answer");
      expect(stored).toMatchObject({ rating: "negative", comment: "wrong answer" });
      const row = await repo.getTurnFeedback("sess-fb", "turn-1");
      expect(row).toMatchObject({ rating: "negative", comment: "wrong answer" });
      expect(row?.updatedAt).toBeInstanceOf(Date);
    });

    it("second insertTurnFeedback returns null and does not overwrite the first", async () => {
      // Write-once contract: ON CONFLICT DO NOTHING + composite PK means a
      // racing or stale second insert gets no row back. The route maps the
      // null return into a 409 so callers can't silently overwrite.
      const first = await repo.insertTurnFeedback("sess-fb", "turn-1", "negative", "first");
      expect(first).not.toBeNull();
      const second = await repo.insertTurnFeedback("sess-fb", "turn-1", "positive", "better");
      expect(second).toBeNull();

      const row = await repo.getTurnFeedback("sess-fb", "turn-1");
      expect(row).toMatchObject({ rating: "negative", comment: "first" });

      const all = (await testDb.db.all(sql`
        SELECT count(*) as c FROM webchat_turn_feedback
        WHERE session_id = 'sess-fb' AND turn_id = 'turn-1'
      `)) as Array<{ c: number }>;
      expect(all[0]?.c).toBe(1);
    });

    it("hasTurnInSession returns true only when a message with that turn lives in the session", async () => {
      await repo.createSession("sess-other-fb", "Other Feedback Session");
      await repo.addMessage("anchor-here", "sess-fb", "trace", "[]", "turn-here");
      await repo.addMessage("anchor-there", "sess-other-fb", "trace", "[]", "turn-there");

      await expect(repo.hasTurnInSession("sess-fb", "turn-here")).resolves.toBe(true);
      // turnId exists in the system but belongs to a different session.
      await expect(repo.hasTurnInSession("sess-fb", "turn-there")).resolves.toBe(false);
      // turnId never recorded for any session.
      await expect(repo.hasTurnInSession("sess-fb", "unknown-turn")).resolves.toBe(false);
    });

    it("cascades to feedback rows when the session is deleted", async () => {
      await repo.insertTurnFeedback("sess-fb", "turn-1", "positive", null);
      await repo.insertTurnFeedback("sess-fb", "turn-2", "negative", null);
      await repo.deleteSession("sess-fb");

      const remaining = (await testDb.db.all(sql`
        SELECT count(*) as c FROM webchat_turn_feedback WHERE session_id = 'sess-fb'
      `)) as Array<{ c: number }>;
      expect(remaining[0]?.c).toBe(0);
    });

    it("FK ON DELETE CASCADE clears feedback even when the explicit delete is bypassed", async () => {
      // Bypass deleteSession (which already issues an explicit feedback delete)
      // and delete the parent row directly. The DB-level cascade must clean
      // feedback rows by itself — this is the defense-in-depth guarantee.
      await repo.insertTurnFeedback("sess-fb", "turn-1", "negative", null);
      await testDb.db.delete(romeSessions).where(eq(romeSessions.id, "sess-fb"));
      await expect(repo.getTurnFeedback("sess-fb", "turn-1")).resolves.toBeNull();
    });

    it("deleteSession is atomic — a failure inside the transaction rolls back all three deletes", async () => {
      // Stub the underlying transaction so the third delete throws. The
      // session row must still exist (transaction rolls back), and the
      // feedback row must remain — guarding against the previously-reported
      // partial-failure leak where messages got deleted but the session row
      // survived.
      await repo.insertTurnFeedback("sess-fb", "turn-1", "negative", "draft");
      await repo.addMessage("msg-1", "sess-fb", "user", "[]", "turn-1");

      const original = testDb.db.transaction.bind(testDb.db);
      const spy = rs
        .spyOn(testDb.db, "transaction")
        .mockImplementation((cb: Parameters<typeof original>[0]) =>
          original((tx) => {
            // Inject a failure mid-transaction.
            cb(tx);
            throw new Error("simulated mid-transaction failure");
          }),
        );

      await expect(repo.deleteSession("sess-fb")).rejects.toThrow(/simulated/);
      spy.mockRestore();

      const session = await repo.getSession("sess-fb");
      expect(session).not.toBeNull();
      const feedback = await repo.getTurnFeedback("sess-fb", "turn-1");
      expect(feedback).not.toBeNull();
    });
  });
});
