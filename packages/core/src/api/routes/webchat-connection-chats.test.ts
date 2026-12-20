import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { runWithSessionActor, type SessionActor } from "../../access/session-actor.js";
import type { ConciergeConnectionChat, ConciergeService } from "../../concierge/service.js";
import { buildTestDeps, createTestDb, type TestDb, type TestDeps } from "../../test/helpers.js";
import { seedBaseline } from "../../test/seeds.js";
import { createWebchatRuntime } from "./webchat.js";

// A chat on a connection the Concierge answers is read on the dashboard, and
// only its people speak in it, on their platform
// (docs/domains/chats.md#chat-on-a-connection).
describe("a chat on a connection on the chat routes", () => {
  let testDb: TestDb;
  let deps: TestDeps;
  let chatId: string;
  let threadId: string;
  const guardian: SessionActor = { kind: "guardian", userId: "seat-1", via: "cookie" };
  const ann: SessionActor = { kind: "visitor", accountId: "acct-ann", email: "ann@example.com" };

  beforeEach(async () => {
    testDb = createTestDb();
    deps = await buildTestDeps(testDb.db);
    await seedBaseline(testDb.db);
    const repo = deps.webchatRepo as TestDeps["webchatRepo"] & {
      ensureChannelChat(input: {
        channel: string;
        threadId: string;
        threadName?: string;
        threadType?: "private" | "group";
        parentThreadId?: string;
        agentName: string;
      }): Promise<{ id: string }>;
    };
    chatId = (
      await repo.ensureChannelChat({
        channel: "discord_app",
        threadId: "301",
        threadName: "plans",
        threadType: "group",
        agentName: "main",
      })
    ).id;
    const chat: ConciergeConnectionChat = {
      id: chatId,
      name: "plans",
      channel: "discord_app",
      threadId: "301",
      platform: "discord",
      connectionKind: "discord_app",
      place: "plans",
      direct: false,
      reachable: true,
      owner: "guardian",
      activityAt: new Date(),
      pinnedAt: null,
    };
    // A platform thread in that channel, whose row names the channel's as its parent.
    threadId = (
      await repo.ensureChannelChat({
        channel: "discord_app",
        threadId: "302",
        parentThreadId: "301",
        threadName: "dates",
        threadType: "group",
        agentName: "main",
      })
    ).id;
    deps.concierge = {
      conciergeConnectionChat: async (id: string) =>
        id === chatId ? chat : id === threadId ? { ...chat, id: threadId, threadId: "302" } : null,
      deps: {},
    } as unknown as ConciergeService;
  });

  afterEach(() => {
    rs.restoreAllMocks();
    testDb.close();
  });

  const request = (actor: SessionActor, path: string, init?: RequestInit) =>
    runWithSessionActor(actor, () => createWebchatRuntime(deps).routes.request(path, init));
  const at = (path = "") => `/chat/sessions/${encodeURIComponent(chatId)}${path}`;
  const json = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  it("reads as a chat, with where it is and whether the caller keeps it", async () => {
    const read = await request(guardian, at());
    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toMatchObject({
      id: chatId,
      name: "plans",
      connection: { platform: "discord", place: "plans", reachable: true },
      canChangeSettings: true,
    });
    await expect((await request(ann, at())).json()).resolves.toMatchObject({
      canChangeSettings: false,
    });
    expect((await request(guardian, at("/messages"))).status).toBe(200);
  });

  it("keeps no read mark, so nothing in it reads as unread", async () => {
    await deps.webchatRepo.markSessionRead(chatId);
    await expect((await request(guardian, at())).json()).resolves.toMatchObject({
      lastSeenActivityAt: null,
      unread: false,
    });
    const mark = rs.spyOn(deps.webchatRepo, "markSessionRead");
    const read = await request(guardian, at("/read"), { method: "POST" });
    expect(read.status).toBe(200);
    await expect(read.json()).resolves.toEqual({
      sessionId: chatId,
      lastSeenActivityAt: null,
      unread: false,
    });
    expect(mark).not.toHaveBeenCalled();
    // Nor does any other answer about it, such as its pin's.
    await deps.webchatRepo.addBackendMessage(chatId, "turn-1", [{ type: "text", content: "Hi." }]);
    await expect(
      (await request(guardian, at("/pin"), json("PATCH", { pinned: true }))).json(),
    ).resolves.toMatchObject({ lastSeenActivityAt: null, unread: false });
    // Even a mark left from before it was on a connection counts nothing.
    rs.spyOn(deps.webchatRepo, "unreadAtOpen").mockResolvedValue({ count: 3, firstId: "x" });
    await expect((await request(guardian, at())).json()).resolves.toMatchObject({
      unreadAtOpen: { count: 0, firstId: null },
    });
  });

  it("reads as a topic chat, a channel and a platform thread in it alike", async () => {
    // Both rows record the main agent, and the thread names the channel as its parent.
    await expect((await request(guardian, at())).json()).resolves.toMatchObject({
      kind: "topic",
    });
    const thread = await request(guardian, `/chat/sessions/${encodeURIComponent(threadId)}`);
    await expect(thread.json()).resolves.toMatchObject({ id: threadId, kind: "topic" });
  });

  it("refuses a message from the dashboard", async () => {
    const sent = await request(guardian, at("/turns"), json("POST", { message: "Hi" }));
    expect(sent.status).toBe(409);
    await expect(sent.json()).resolves.toMatchObject({ code: "on_connection" });
  });

  it("lets no loopback caller rename a topic chat or reset its model", async () => {
    const topic = "topic-loopback";
    await deps.webchatRepo.createSession(
      topic,
      "Trip",
      undefined,
      undefined,
      null,
      undefined,
      "core:concierge",
    );
    const loopback: SessionActor = { kind: "guardian", userId: "seat-1", via: "loopback" };
    const route = (path: string) => `/chat/sessions/${topic}${path}`;
    expect((await request(loopback, route("/name"), json("PATCH", { name: "Mine" }))).status).toBe(
      403,
    );
    expect(
      (await request(loopback, route("/model/follow-default"), { method: "POST" })).status,
    ).toBe(403);
    expect((await deps.webchatRepo.getSession(topic))?.name).toBe("Trip");
    expect((await request(guardian, route("/name"), json("PATCH", { name: "Mine" }))).status).toBe(
      200,
    );
  });

  it("lets only the owner who keeps it pin it, and the whole team pick its model", async () => {
    expect((await request(ann, at("/pin"), json("PATCH", { pinned: true }))).status).toBe(403);
    const pin = await request(guardian, at("/pin"), json("PATCH", { pinned: true }));
    expect(pin.status).toBe(200);
    // Stored on its own row, which is a channel's, not a dashboard chat's.
    expect((await deps.webchatRepo.getSession(chatId))?.pinnedAt).toBeTruthy();
    expect((await request(guardian, at("/pin"), json("PATCH", { pinned: false }))).status).toBe(
      200,
    );
    expect((await deps.webchatRepo.getSession(chatId))?.pinnedAt ?? null).toBeNull();
    // Its model is one of its Settings, which are the team's, and never
    // Rome's loopback work's.
    expect(
      (await request(ann, at("/model"), json("PATCH", { largeModelSelection: "auto" }))).status,
    ).toBe(200);
    const loopback: SessionActor = { kind: "guardian", userId: "seat-1", via: "loopback" };
    expect(
      (await request(loopback, at("/model"), json("PATCH", { largeModelSelection: "auto" })))
        .status,
    ).toBe(403);
    // A platform thread is no fork: its owner picks its model too.
    const thread = `/chat/sessions/${encodeURIComponent(threadId)}/model`;
    expect(
      (await request(guardian, thread, json("PATCH", { largeModelSelection: "auto" }))).status,
    ).toBe(200);
    // It is never renamed, archived or deleted here.
    expect((await request(guardian, at("/name"), json("PATCH", { name: "Plans" }))).status).toBe(
      404,
    );
    expect(
      (await request(guardian, at("/archive"), json("PATCH", { archived: true }))).status,
    ).toBe(404);
    expect((await request(guardian, at(), { method: "DELETE" })).status).toBe(404);
  });
});
