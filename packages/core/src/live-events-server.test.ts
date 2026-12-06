import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { WebSocket } from "ws";
import type { LiveEventEmit } from "./lib/live-event.js";
import type { LiveEventsServerMessage } from "@rome/api-types/live-events";
import type { AppCatalog } from "./apps/catalog.js";
import type { CatalogEvent, SubscriberHandler } from "./apps/state.js";
import { subscribeCatalogChanges } from "./api/routes/apps.js";
import { createWebchatRuntime, type WebchatRuntime } from "./api/routes/webchat.js";
import { CONCIERGE_AGENT_ID } from "./concierge/service.js";
import { guardianAuth } from "./db/schema.js";
import { createSession, createVisitorSession } from "./access/auth.js";
import { DashboardAccessState } from "./access/dashboard-access-state.js";
import { PhoneWatching } from "./lib/phone-watching.js";
import { DashboardActivity } from "./lib/dashboard-activity.js";
import {
  attachLiveEventsServer,
  type LiveEventSources,
  MAX_SUBSCRIPTIONS_PER_SOCKET,
} from "./live-events-server.js";
import { buildTestDeps, createTestDb, type TestDb } from "./test/helpers.js";
import type { ChatsWebChatRepository } from "./webchat/chats-webchat-repository.js";
import type { ComputerAccessPart } from "@rome/api-types/chat";

type ServerMessage = LiveEventsServerMessage;

class TestClient {
  readonly messages: ServerMessage[] = [];
  private waiters: Array<() => void> = [];

  constructor(readonly ws: WebSocket) {
    ws.on("message", (raw) => {
      this.messages.push(JSON.parse(raw.toString()) as ServerMessage);
      for (const wake of this.waiters.splice(0)) wake();
    });
  }

  send(message: unknown): void {
    this.ws.send(JSON.stringify(message));
  }

  /** Resolves with the first message, received or future, that matches. */
  async next(match: (message: ServerMessage) => boolean): Promise<ServerMessage> {
    for (;;) {
      const found = this.messages.find(match);
      if (found) return found;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for message")), 3_000);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async subscribe(topic: string): Promise<void> {
    this.send({ type: "subscribe", topic });
    await this.next((m) => m.type === "subscribed" && m.topic === topic);
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.ws.readyState === WebSocket.CLOSED) return resolve();
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }
}

function upgradeStatus(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events`, { headers });
    ws.on("open", () => {
      ws.close();
      resolve(101);
    });
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.on("error", reject);
  });
}

const visitorHeaders = () => ({
  "x-forwarded-for": "203.0.113.1",
  "x-forwarded-host": "rome.example",
  "x-forwarded-proto": "http",
  cookie: `rome_visitor=${createVisitorSession("account-1", "visitor@example.com")}`,
  origin: "http://rome.example",
});

describe("live events WebSocket", () => {
  let testDb: TestDb;
  let projectsRoot: string;
  let server: Server;
  let port: number;
  let runtime: WebchatRuntime;
  let deps: Awaited<ReturnType<typeof buildTestDeps>>;
  let live: { close(): void };
  let activeSubscriptions: number;
  let dashboardAccess: DashboardAccessState;
  let phoneWatching: PhoneWatching;
  let dashboardActivity: DashboardActivity;
  const catalogHandlers = new Set<SubscriberHandler>();
  const nameListeners = new Set<LiveEventEmit>();
  const clients: TestClient[] = [];
  const originalProjectsRoot = process.env.ROME_PROJECTS_ROOT;

  const fireCatalog = (event: Pick<CatalogEvent, "appId" | "change">) => {
    for (const handler of catalogHandlers) void handler({ ...event, current: null });
  };

  async function connect(headers: Record<string, string> = {}): Promise<TestClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events`, { headers });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    const client = new TestClient(ws);
    clients.push(client);
    return client;
  }

  it("carries agent renames on chat.status without a new topic", async () => {
    const client = await connect();
    client.send({ type: "subscribe", topic: "chat.status" });
    await client.next((message) => message.type === "subscribed");
    for (const listener of nameListeners) listener("agent_name_changed", { agentName: "Pebble" });
    expect(await client.next((message) => message.type === "event")).toEqual({
      type: "event",
      topic: "chat.status",
      event: "agent_name_changed",
      data: { agentName: "Pebble" },
    });
  });

  beforeEach(async () => {
    projectsRoot = mkdtempSync(join(tmpdir(), "rome-live-events-"));
    process.env.ROME_PROJECTS_ROOT = projectsRoot;
    testDb = createTestDb();
    await testDb.db.insert(guardianAuth).values({
      id: "auth-1",
      userId: "guardian-1",
      passwordHash: "irrelevant",
      createdAt: new Date(),
    });
    deps = await buildTestDeps(testDb.db);
    nameListeners.clear();
    deps.agentNameEvents = {
      subscribe(emit) {
        nameListeners.add(emit);
        return () => {
          nameListeners.delete(emit);
        };
      },
    };
    runtime = createWebchatRuntime(deps).runtime;
    catalogHandlers.clear();
    const catalog = {
      subscribe(handler: SubscriberHandler) {
        catalogHandlers.add(handler);
        return () => catalogHandlers.delete(handler);
      },
    } as unknown as AppCatalog;
    activeSubscriptions = 0;
    const track = (unsubscribe: () => void) => {
      activeSubscriptions++;
      return () => {
        activeSubscriptions--;
        unsubscribe();
      };
    };
    const sources: LiveEventSources = {
      subscribeChatStatus: (emit) => track(runtime.subscribeStatusEvents(emit)),
      hasChatSession: (sessionId) => runtime.hasStoredSession(sessionId),
      subscribeChatSession: (sessionId, emit, actor) =>
        track(runtime.subscribeSessionEvents(sessionId, emit, actor)),
      subscribeAppCatalog: (emit) => track(subscribeCatalogChanges(catalog, emit)),
      // Each owner's one chat, told on subscribe, as the activity tracker does.
      subscribeConciergeActivity: (owner, emit) => {
        emit("concierge_activity", {
          chatId: owner === "guardian" ? "concierge" : "visitor-main",
          activity: { kind: "idle" },
          at: 1,
        });
        return track(() => {});
      },
      // The guardian's main chat is the only Concierge chat there is.
      chatTasks: async (chatId) =>
        chatId === "concierge"
          ? (emit) => {
              emit("tasks_changed", { chatId });
              return track(() => {});
            }
          : null,
    };
    server = createServer();
    dashboardAccess = new DashboardAccessState();
    dashboardAccess.setCloudEmailAccess(["visitor@example.com"]);
    phoneWatching = new PhoneWatching();
    dashboardActivity = new DashboardActivity();
    live = attachLiveEventsServer(
      server,
      testDb.db,
      dashboardAccess,
      sources,
      phoneWatching,
      dashboardActivity,
    );
    port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
    });
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    // The server tears down after the client sees the close, so wait for it
    // before the next test resets the counter.
    await rs.waitFor(() => expect(activeSubscriptions).toBe(0));
    live.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    testDb.close();
    rmSync(projectsRoot, { recursive: true, force: true });
    if (originalProjectsRoot === undefined) delete process.env.ROME_PROJECTS_ROOT;
    else process.env.ROME_PROJECTS_ROOT = originalProjectsRoot;
  });

  it("admits a guardian and refuses anonymous and cross-origin upgrades", async () => {
    const proxied = { "x-forwarded-for": "203.0.113.1" };
    expect(await upgradeStatus(port, proxied)).toBe(401);

    const cookie = `rome_session=${createSession("guardian-1")}`;
    const forwarded = { "x-forwarded-host": "rome.example", "x-forwarded-proto": "http" };
    expect(
      await upgradeStatus(port, {
        ...proxied,
        ...forwarded,
        cookie,
        origin: "http://other.rome.example",
      }),
    ).toBe(403);
    expect(
      await upgradeStatus(port, {
        ...proxied,
        ...forwarded,
        cookie,
        origin: "http://rome.example",
      }),
    ).toBe(101);
  });

  it("refuses a loopback upgrade from another site's page and admits the dashboard's own", async () => {
    // The in-container browser reaches 127.0.0.1 directly with no cookie or
    // X-Forwarded-For, so only Origin tells the dashboard from a page it visited.
    expect(await upgradeStatus(port, { origin: "https://evil.example" })).toBe(403);
    expect(
      await upgradeStatus(port, { origin: "https://evil.example", "sec-fetch-site": "cross-site" }),
    ).toBe(403);
    expect(await upgradeStatus(port, { origin: `http://127.0.0.1:${port}` })).toBe(101);
    expect(await upgradeStatus(port, {})).toBe(101);
  });

  it("gives a dashboard admin every topic, the app catalog included", async () => {
    const proxied = {
      "x-forwarded-for": "203.0.113.1",
      "x-forwarded-host": "rome.example",
      "x-forwarded-proto": "http",
    };
    const visitorCookie = (email: string) =>
      `rome_visitor=${createVisitorSession("account-1", email)}`;
    expect(
      await upgradeStatus(port, {
        ...proxied,
        cookie: visitorCookie("stranger@example.com"),
        origin: "http://rome.example",
      }),
    ).toBe(401);
    expect(
      await upgradeStatus(port, {
        ...proxied,
        cookie: visitorCookie("visitor@example.com"),
        origin: "http://other.rome.example",
      }),
    ).toBe(403);

    await deps.webchatRepo.createSession("sess-a", "A");
    const client = await connect({
      ...proxied,
      cookie: visitorCookie("visitor@example.com"),
      origin: "http://rome.example",
    });
    await client.subscribe("chat.status");
    await client.subscribe("chat.session:sess-a");
    await client.subscribe("apps.catalog");
    expect(catalogHandlers.size).toBe(1);
  });

  it("opens the guardian's Concierge chat to a member, and tells them of their own activity", async () => {
    const client = await connect({
      "x-forwarded-for": "203.0.113.1",
      "x-forwarded-host": "rome.example",
      "x-forwarded-proto": "http",
      cookie: `rome_visitor=${createVisitorSession("account-1", "visitor@example.com")}`,
      origin: "http://rome.example",
    });
    const conciergeChat = (id: string, ownerKey: string | null) =>
      deps.webchatRepo.createSession(
        id,
        "Concierge",
        undefined,
        undefined,
        undefined,
        undefined,
        CONCIERGE_AGENT_ID,
        "webchat",
        null,
        { ownerKey },
      );
    await conciergeChat("concierge", null);
    await conciergeChat("visitor-main", "visitor:account-1");
    await client.subscribe("chat.session:concierge");
    await client.subscribe("chat.session:visitor-main");

    // concierge.activity tells a person about their own chats only.
    await client.subscribe("concierge.activity");
    expect(
      await client.next((m) => m.type === "event" && m.topic === "concierge.activity"),
    ).toMatchObject({ event: "concierge_activity", data: { chatId: "visitor-main" } });
  });

  it("serves a Concierge chat's task list topic to every member", async () => {
    for (const client of [await connect(), await connect(visitorHeaders())]) {
      await client.subscribe("chat.tasks:concierge");
      expect(
        await client.next((m) => m.type === "event" && m.topic === "chat.tasks:concierge"),
      ).toMatchObject({ event: "tasks_changed", data: { chatId: "concierge" } });
      client.send({ type: "subscribe", topic: "chat.tasks:gone" });
      expect(
        await client.next((m) => m.type === "error" && m.topic === "chat.tasks:gone"),
      ).toMatchObject({ message: "Not found" });
    }
  });

  it("answers the retired concierge.tasks topic as unknown and keeps the socket", async () => {
    const client = await connect();
    client.send({ type: "subscribe", topic: "concierge.tasks" });
    expect(
      await client.next((m) => m.type === "error" && m.topic === "concierge.tasks"),
    ).toMatchObject({ message: "Unknown topic" });
    await client.subscribe("chat.status");
  });

  it("acknowledges chat.status before replaying the running snapshot, then streams changes", async () => {
    await deps.webchatRepo.createSession("sess-running", "Running");
    const turn = deps.agentTurnStreamRegistry.register({
      sessionId: "sess-running",
      chatId: "sess-running",
      turnId: "turn-1",
    });
    const client = await connect();
    await client.subscribe("chat.status");

    const snapshot = await client.next((m) => m.type === "event");
    expect(client.messages.indexOf(snapshot)).toBeGreaterThan(
      client.messages.findIndex((m) => m.type === "subscribed"),
    );
    expect(snapshot).toEqual({
      type: "event",
      topic: "chat.status",
      event: "session_running",
      data: { sessionId: "sess-running", running: true },
    });

    turn.finish();
    expect(
      await client.next(
        (m) => m.type === "event" && (m.data as { running: boolean }).running === false,
      ),
    ).toMatchObject({ data: { sessionId: "sess-running", running: false } });
  });

  it("counts only the chat the guardian's phone watches, never its data subscriptions", async () => {
    await deps.webchatRepo.createSession("sess-a", "A");
    await deps.webchatRepo.createSession("sess-b", "B");
    const phone = await connect({ "x-rome-client": "phone" });
    // The phone follows B's data (its name, its rows) but shows A.
    await phone.subscribe("chat.session:sess-b");
    await phone.subscribe("chat.watch:sess-a");
    expect(phoneWatching.isWatching("guardian", "sess-a")).toBe(true);
    expect(phoneWatching.isWatching("guardian", "sess-b")).toBe(false);

    // The chat on screen moves to B: the watch moves with it.
    phone.send({ type: "unsubscribe", topic: "chat.watch:sess-a" });
    await phone.subscribe("chat.watch:sess-b");
    await rs.waitFor(() => expect(phoneWatching.isWatching("guardian", "sess-a")).toBe(false));
    expect(phoneWatching.isWatching("guardian", "sess-b")).toBe(true);

    // The phone's goodbye: closing stops the count at once.
    await phone.close();
    await rs.waitFor(() => expect(phoneWatching.isWatching("guardian", "sess-b")).toBe(false));
  });

  it("never counts a watch from the dashboard", async () => {
    await deps.webchatRepo.createSession("sess-a", "A");
    const web = await connect();
    await web.subscribe("chat.watch:sess-a");
    expect(phoneWatching.isWatching("guardian", "sess-a")).toBe(false);
  });

  it("counts a visitor's phone watch for that visitor alone", async () => {
    await deps.webchatRepo.createSession("sess-a", "A");
    await deps.webchatRepo.createSession(
      "visitor-chat",
      "Mine",
      undefined,
      undefined,
      undefined,
      undefined,
      CONCIERGE_AGENT_ID,
      "webchat",
      null,
      { ownerKey: "visitor:account-1" },
    );
    const phone = await connect({ ...visitorHeaders(), "x-rome-client": "phone" });
    await phone.subscribe("chat.watch:visitor-chat");
    expect(phoneWatching.isWatching("visitor:account-1", "visitor-chat")).toBe(true);
    expect(phoneWatching.isWatching("guardian", "visitor-chat")).toBe(false);
    // A chat the visitor may open but the guardian owns: the watch is the
    // visitor's, so it never holds back the guardian's push there.
    await phone.subscribe("chat.watch:sess-a");
    expect(phoneWatching.isWatching("guardian", "sess-a")).toBe(false);
  });

  it("counts the guardian's dashboard as active from its signal, and notes when it says away", async () => {
    const web = await connect();
    expect(dashboardActivity.isActive("guardian")).toBe(false);
    web.send({ type: "activity", state: "active" });
    // Frames run in order, so this ack means the signal before it is counted.
    await web.subscribe("chat.status");
    expect(dashboardActivity.isActive("guardian")).toBe(true);
    web.send({ type: "activity", state: "away" });
    await web.subscribe("apps.catalog");
    // Away starts the grace; DashboardActivity's own tests cover its end.
    const [seen] = dashboardActivity.seen().get("guardian") ?? [];
    expect(seen).toMatchObject({ client: "browser", counts: true });
    expect(seen?.awayAgoS).not.toBeNull();
    expect(web.messages.some((m) => m.type === "error")).toBe(false);
  });

  it("tells the desktop app's dashboard from a browser's by its user agent", async () => {
    await connect({
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Rome/1.2.1 Chrome/142.0.0.0 Electron/39.0.0 Safari/537.36",
    });
    await connect({
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36",
    });
    await rs.waitFor(() => expect(dashboardActivity.seen().get("guardian")).toHaveLength(2));
    const clients = dashboardActivity
      .seen()
      .get("guardian")
      ?.map((seen) => seen.client);
    expect(clients?.sort()).toEqual(["browser", "desktop app"]);
  });

  it("stops counting the guardian's dashboard once its socket closes", async () => {
    const web = await connect();
    web.send({ type: "activity", state: "active" });
    await web.subscribe("chat.status");
    expect(dashboardActivity.isActive("guardian")).toBe(true);
    await web.close();
    await rs.waitFor(() => expect(dashboardActivity.isActive("guardian")).toBe(false));
  });

  it("counts a visitor's dashboard for that visitor alone, and never the phone's activity", async () => {
    const visitor = await connect(visitorHeaders());
    visitor.send({ type: "activity", state: "active" });
    await visitor.subscribe("chat.status");
    expect(dashboardActivity.isActive("visitor:account-1")).toBe(true);
    expect(dashboardActivity.isActive("guardian")).toBe(false);
    const phone = await connect({ "x-rome-client": "phone" });
    phone.send({ type: "activity", state: "active" });
    await phone.subscribe("chat.status");
    expect(dashboardActivity.isActive("guardian")).toBe(false);
  });

  // A chat's stream is checked once, when it opens (docs/design/access.md), so
  // a member removed while watching keeps it. What a Computer Use card says is
  // decided per watcher instead: only the guardian hears how the approval went (#3108).
  it("hands a member removed while watching only the hidden Computer Use card", async () => {
    const chats = deps.webchatRepo as ChatsWebChatRepository;
    await chats.createSession("mac-access", "Mac access");
    const guardian = await connect();
    const member = await connect(visitorHeaders());
    await guardian.subscribe("chat.session:mac-access");
    await member.subscribe("chat.session:mac-access");
    dashboardAccess.setCloudEmailAccess([]);

    const card: ComputerAccessPart = {
      type: "computer_access",
      deviceId: "private-mac",
      requestId: "private-request",
      status: "needs_system_permission",
      missing: ["screen_recording"],
      guideOpened: true,
      revision: 2,
    };
    expect(chats.writeComputerAccessCard("mac-access", card, undefined, () => true)).toBe(true);
    const [row] = await chats.getMessages("mac-access");
    const authorized: ComputerAccessPart = { ...card, status: "authorized", revision: 3 };
    delete authorized.missing;
    expect(chats.writeComputerAccessCard("mac-access", authorized, row.id, () => true)).toBe(true);

    const inserts = (client: TestClient) =>
      rs.waitFor(() => {
        const found = client.messages.filter(
          (m) => m.type === "event" && m.event === "message_insert",
        );
        expect(found).toHaveLength(2);
        return JSON.stringify(found);
      });
    const heard = await inserts(member);
    for (const value of ["private-mac", "private-request", "needs_system_permission", "authorized"])
      expect(heard).not.toContain(value);
    expect(heard).toContain(String.raw`\"hidden\":true`);
    const told = await inserts(guardian);
    for (const value of ["private-request", "screen_recording", "authorized"])
      expect(told).toContain(value);
  });

  it("forwards session events for the subscribed session only, until unsubscribed", async () => {
    await deps.webchatRepo.createSession("sess-a", "A");
    await deps.webchatRepo.createSession("sess-b", "B");
    const client = await connect();
    await client.subscribe("chat.session:sess-a");

    await deps.webchatRepo.addBackendReplyMessage("sess-b", "turn-b", "Not for this view.");
    await deps.webchatRepo.addBackendReplyMessage("sess-a", "turn-a", "Reply for A.");
    const insert = await client.next((m) => m.type === "event" && m.event === "message_insert");
    expect(insert).toMatchObject({ topic: "chat.session:sess-a" });
    expect(JSON.stringify(insert)).toContain("Reply for A.");
    expect(JSON.stringify(client.messages)).not.toContain("Not for this view.");

    await deps.webchatRepo.updateSessionName("sess-a", "Renamed");
    expect(
      await client.next((m) => m.type === "event" && m.event === "session_name"),
    ).toMatchObject({ data: { sessionId: "sess-a", name: "Renamed" } });

    client.send({ type: "unsubscribe", topic: "chat.session:sess-a" });
    await client.subscribe("apps.catalog");
    expect(activeSubscriptions).toBe(1);
    const before = client.messages.length;
    await deps.webchatRepo.updateSessionName("sess-a", "Renamed again");
    fireCatalog({ appId: "notes", change: "changed" });
    expect(await client.next((m) => m.type === "event" && m.topic === "apps.catalog")).toEqual({
      type: "event",
      topic: "apps.catalog",
      event: "catalog-change",
      data: { appId: "notes", change: "changed" },
    });
    expect(client.messages.slice(before).every((m) => m.topic === "apps.catalog")).toBe(true);
  });

  it("rejects unknown topics, malformed ids, missing sessions, and junk frames", async () => {
    const client = await connect();
    client.send({ type: "subscribe", topic: "turn:abc" });
    client.send({ type: "subscribe", topic: "chat.session:../etc" });
    client.send({ type: "subscribe", topic: "chat.session:missing" });
    client.ws.send("not json");

    expect(await client.next((m) => m.type === "error" && m.topic === "turn:abc")).toMatchObject({
      message: "Unknown topic",
    });
    expect(
      await client.next((m) => m.type === "error" && m.topic === "chat.session:../etc"),
    ).toMatchObject({ message: "Unknown topic" });
    expect(
      await client.next((m) => m.type === "error" && m.topic === "chat.session:missing"),
    ).toMatchObject({ message: "Not found" });
    expect(await client.next((m) => m.type === "error" && m.topic === undefined)).toMatchObject({
      message: "Invalid message",
    });
    expect(client.messages.some((m) => m.type === "subscribed")).toBe(false);
    expect(activeSubscriptions).toBe(0);
  });

  it("caps subscriptions per socket", async () => {
    const client = await connect();
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_SOCKET; i++) {
      await deps.webchatRepo.createSession(`sess-${i}`, `Chat ${i}`);
      client.send({ type: "subscribe", topic: `chat.session:sess-${i}` });
    }
    client.send({ type: "subscribe", topic: "chat.status" });
    expect(await client.next((m) => m.type === "error")).toEqual({
      type: "error",
      topic: "chat.status",
      message: "Too many subscriptions",
    });
    await client.next((m) => m.type === "subscribed" && m.topic === "chat.session:sess-31");
    expect(activeSubscriptions).toBe(MAX_SUBSCRIPTIONS_PER_SOCKET);
  });

  it("holds the phone's watch past the cap, one per socket", async () => {
    const phone = await connect({ "x-rome-client": "phone" });
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_SOCKET; i++) {
      await deps.webchatRepo.createSession(`sess-${i}`, `Chat ${i}`);
      phone.send({ type: "subscribe", topic: `chat.session:sess-${i}` });
    }
    await phone.next((m) => m.type === "subscribed" && m.topic === "chat.session:sess-31");
    await phone.subscribe("chat.watch:sess-0");
    expect(phoneWatching.isWatching("guardian", "sess-0")).toBe(true);

    // A second watch replaces the first rather than adding to it.
    await phone.subscribe("chat.watch:sess-1");
    expect(phoneWatching.isWatching("guardian", "sess-0")).toBe(false);
    expect(phoneWatching.isWatching("guardian", "sess-1")).toBe(true);
    expect(phone.messages.some((m) => m.type === "error")).toBe(false);
  });

  it("never counts a watch unsubscribed before its check resolves", async () => {
    await deps.webchatRepo.createSession("sess-a", "A");
    const phone = await connect({ "x-rome-client": "phone" });
    phone.send({ type: "subscribe", topic: "chat.watch:sess-a" });
    phone.send({ type: "unsubscribe", topic: "chat.watch:sess-a" });
    // Frames run in order, so this one resolving means the watch's check has too.
    await phone.subscribe("chat.session:sess-a");
    expect(phoneWatching.isWatching("guardian", "sess-a")).toBe(false);
    expect(phone.messages.some((m) => m.topic === "chat.watch:sess-a")).toBe(false);
  });

  it("releases every source listener when the socket closes", async () => {
    await deps.webchatRepo.createSession("sess-a", "A");
    const client = await connect();
    await client.subscribe("chat.status");
    await client.subscribe("apps.catalog");
    await client.subscribe("chat.session:sess-a");
    expect(activeSubscriptions).toBe(3);
    expect(catalogHandlers.size).toBe(1);

    await client.close();
    await rs.waitFor(() => expect(activeSubscriptions).toBe(0));
    expect(catalogHandlers.size).toBe(0);
  });
});
