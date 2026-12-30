import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import {
  ConciergeService,
  type ConciergeDeps,
  ChatSettingsError,
} from "../../concierge/service.js";
import type { ConciergeChatSettings } from "@rome/api-types/concierge";
import { chatMemoryPath } from "../../concierge/chat-memory.js";
import { ConciergeTasks } from "../../concierge/tasks.js";
import { ConciergeTasksRepository } from "../../db/repositories/concierge-tasks.js";
import { WebChatRepository } from "../../webchat/repository.js";
import { chatMessages, sessions } from "../../db/schema.js";
import { ChatsWebChatRepository } from "../../webchat/chats-webchat-repository.js";
import {
  COOKIE_NAME,
  createSession,
  createVisitorSession,
  VISITOR_COOKIE_NAME,
} from "../../access/auth.js";
import { runWithSessionActor, sessionActorMiddleware } from "../../access/session-actor.js";
import type { ApiDeps } from "../deps.js";
import { createTestDb, type TestDb } from "../../test/db.js";
import { CONCIERGE_UNREAD_CAP, conciergeRoutes } from "./concierge.js";
import { entryStep } from "../../test/entry-step.js";
import { ChatRepository } from "../../chats/storage/chat-repository.js";
import { MessageRepository } from "../../chats/storage/message-repository.js";
import { directMessageKey } from "../../connections/chat-ids.js";
import { directMessageNames } from "../../chats/accounts/direct-message-names.js";
import { AccountProfilesRepository } from "../../db/repositories/account-profiles.js";

const guardian = { headers: { Cookie: `${COOKIE_NAME}=${createSession("guardian-1")}` } };
const visitorCookie = (accountId: string, email: string) => ({
  headers: { Cookie: `${VISITOR_COOKIE_NAME}=${createVisitorSession(accountId, email)}` },
});
/** Ann is on the dashboard allow-list. */
const ann = visitorCookie("acct-ann", "ann@example.com");
/** The routes behind the actor middleware, as /api mounts them. */
function mount(
  testDb: TestDb,
  concierge: ConciergeService | undefined,
  webchatRepo: ApiDeps["webchatRepo"],
  appCatalog?: ApiDeps["appCatalog"],
  connectionIntros?: ApiDeps["connectionIntros"],
): Hono {
  return new Hono()
    .use("*", sessionActorMiddleware(testDb.db), entryStep(["ann@example.com"]))
    .route("/", conciergeRoutes({ concierge, webchatRepo, appCatalog, connectionIntros }));
}

describe("GET /concierge/session", () => {
  let testDb: TestDb;
  let webchatRepo: WebChatRepository;
  // Signed under the fake clock, so the session has not expired by then.
  const asGuardian = () => ({
    headers: { Cookie: `${COOKIE_NAME}=${createSession("guardian-1")}` },
  });
  const asAnn = () => visitorCookie("acct-ann", "ann@example.com");

  const app = () => {
    const concierge = {
      ensureChatId: async (owner: string) => {
        const id = owner === "guardian" ? "concierge" : `concierge-${owner.replace(":", "-")}`;
        if (!(await webchatRepo.getSession(id))) await webchatRepo.createSession(id, "Concierge");
        return id;
      },
    } as unknown as ConciergeService;
    return mount(testDb, concierge, webchatRepo);
  };

  beforeEach(() => {
    testDb = createTestDb();
    // The repository production wires: what Rome says lands in Chats.
    webchatRepo = new ChatsWebChatRepository(testDb.db);
    rs.useFakeTimers();
    rs.setSystemTime(new Date("2029-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    rs.useRealTimers();
    testDb.close();
  });

  it("returns the chat with the agent messages it got since the last read", async () => {
    await expect((await app().request("/concierge/session", asGuardian())).json()).resolves.toEqual(
      {
        id: "concierge",
        unread: 0,
      },
    );

    rs.setSystemTime(new Date("2029-01-01T00:00:01.000Z"));
    await webchatRepo.addBackendMessage("concierge", "turn-1", [{ type: "text", content: "Hi." }]);
    await webchatRepo.addBackendMessage("concierge", "turn-1", [
      { type: "text", content: "Done." },
    ]);
    await expect((await app().request("/concierge/session", asGuardian())).json()).resolves.toEqual(
      {
        id: "concierge",
        unread: 2,
      },
    );

    await webchatRepo.markSessionRead("concierge");
    await expect((await app().request("/concierge/session", asGuardian())).json()).resolves.toEqual(
      {
        id: "concierge",
        unread: 0,
      },
    );
  });

  it("caps the count", async () => {
    await app().request("/concierge/session", asGuardian());
    rs.setSystemTime(new Date("2029-01-01T00:00:01.000Z"));
    for (let index = 0; index <= CONCIERGE_UNREAD_CAP; index += 1) {
      await webchatRepo.addBackendMessage("concierge", "turn-1", [
        { type: "text", content: `${index}` },
      ]);
    }
    const body = (await (await app().request("/concierge/session", asGuardian())).json()) as {
      unread: number;
    };
    expect(body.unread).toBe(CONCIERGE_UNREAD_CAP);
  });

  it("answers a dashboard admin with their own main chat", async () => {
    await expect((await app().request("/concierge/session", asAnn())).json()).resolves.toEqual({
      id: "concierge-visitor-acct-ann",
      unread: 0,
    });
  });
});

describe("/concierge/connectors", () => {
  let testDb: TestDb;
  const listing = {
    connectors: [
      {
        id: "gmail",
        label: "Gmail",
        connection: { status: "connected" },
        act: true,
        watch: {
          status: "ready",
          account: "me@example.com",
          target: null,
          kinds: [{ kind: "new_mail", label: "New mail from people", default: true }],
          options: [],
          follows: [],
        },
      },
      {
        id: "slack",
        label: "Slack",
        connection: {
          status: "not_connected",
          connect: { kind: "rome_oauth", method: "POST", path: "/api/oauth/slack/start" },
        },
        act: false,
        watch: null,
      },
    ],
    rules: { quietHours: null },
  };

  const app = () => {
    const following = {
      list: async () => listing,
    };
    const concierge = { following } as unknown as ConciergeService;
    return mount(testDb, concierge, new WebChatRepository(testDb.db));
  };
  beforeEach(() => {
    testDb = createTestDb();
  });

  afterEach(() => {
    testDb.close();
  });

  it("answers the same structure the Concierge reads", async () => {
    await expect((await app().request("/concierge/connectors", guardian)).json()).resolves.toEqual(
      listing,
    );
  });
});

describe("/concierge/chats", () => {
  let testDb: TestDb;
  let webchatRepo: WebChatRepository;
  const started: Array<string | undefined> = [];
  const folders: unknown[] = [];
  const startedApps: Array<string | undefined> = [];
  const openedMain = new Set<string>();
  // Weather is running and has a page; Notes has no page; Old is disabled.
  const views: Record<string, object> = {
    weather: {
      appId: "weather",
      state: "installed",
      enabled: true,
      manifest: {},
      web: {},
      displayName: "Weather",
    },
    notes: { appId: "notes", state: "installed", enabled: true, manifest: {} },
    old: { appId: "old", state: "installed", enabled: false, manifest: {}, web: {} },
  };
  const appCatalog = { get: (id: string) => views[id] ?? null } as unknown as ApiDeps["appCatalog"];

  const app = () => {
    const concierge = {
      listChatRows: async () => [
        {
          id: "concierge",
          name: "Concierge",
          main: true,
          activityAt: new Date("2029-01-01T00:00:00.000Z"),
          pinnedAt: null,
        },
        // A listed row's activity time is unix seconds.
        {
          id: "topic-1",
          name: "Calendar",
          main: false,
          activityAt: 1861920001,
          pinnedAt: new Date("2029-01-02T00:00:00.000Z"),
        },
      ],
      listArchivedTopicChatRows: async () => [
        // Newer than every active chat, and a week old.
        {
          id: "topic-archived",
          name: "Trip",
          main: false,
          activityAt: new Date("2030-01-01T00:00:00.000Z"),
          pinnedAt: null,
        },
        {
          id: "topic-archived-old",
          name: "Old trip",
          main: false,
          activityAt: new Date("2020-01-01T00:00:00.000Z"),
          pinnedAt: null,
        },
      ],
      startTopicChat: async (
        _owner: string,
        name?: string,
        workingFolders?: unknown,
        appId?: string,
      ) => {
        if (Array.isArray(workingFolders) && workingFolders.length > 1) {
          throw new ChatSettingsError("workingFolders[1]: the device is offline", "invalid");
        }
        started.push(name);
        if (workingFolders !== undefined) folders.push(workingFolders);
        startedApps.push(appId);
        return {
          id: "topic-2",
          name: name?.trim() ?? "",
          main: false,
          ...(appId ? { appId } : {}),
        };
      },
      openAppMainChat: async (_owner: string, appId: string, name: string) => {
        const created = !openedMain.has(appId);
        openedMain.add(appId);
        return { chat: { id: `app-${appId}`, name, main: false, appId, appMain: true }, created };
      },
    } as unknown as ConciergeService;
    return mount(testDb, concierge, webchatRepo, appCatalog);
  };

  beforeEach(() => {
    testDb = createTestDb();
    webchatRepo = new ChatsWebChatRepository(testDb.db);
    started.length = 0;
    folders.length = 0;
    startedApps.length = 0;
    openedMain.clear();
  });
  afterEach(() => testDb.close());

  it("lists the Concierge chats, each with its unread count, last activity and pin, and their total", async () => {
    await webchatRepo.createSession("concierge", "Concierge");
    rs.useFakeTimers();
    rs.setSystemTime(new Date("2029-01-01T00:00:00.000Z"));
    await webchatRepo.createSession("topic-1", "Calendar");
    rs.setSystemTime(new Date("2029-01-01T00:00:01.000Z"));
    await webchatRepo.addBackendMessage("topic-1", "turn-1", [{ type: "text", content: "Hi." }]);
    rs.useRealTimers();
    await expect((await app().request("/concierge/chats", guardian)).json()).resolves.toEqual({
      chats: [
        {
          id: "concierge",
          name: "Concierge",
          main: true,
          unread: 0,
          activityAt: "2029-01-01T00:00:00.000Z",
          pinnedAt: null,
        },
        {
          id: "topic-1",
          name: "Calendar",
          main: false,
          unread: 1,
          activityAt: "2029-01-01T00:00:01.000Z",
          pinnedAt: "2029-01-02T00:00:00.000Z",
        },
      ],
      unreadTotal: 1,
    });
  });

  it("lists archived topic chats after the others under status archived or all, never in Older, and refuses another status", async () => {
    const ids = async (status: string) => {
      const res = await app().request(`/concierge/chats?status=${status}`, guardian);
      const body = (await res.json()) as {
        chats: Array<{ id: string; archived?: true; older?: true }>;
      };
      return body.chats.map((chat) => [chat.id, chat.archived ?? false, chat.older ?? false]);
    };
    expect(await ids("archived")).toEqual([
      ["topic-archived", true, false],
      ["topic-archived-old", true, false],
    ]);
    expect(await ids("all")).toEqual([
      ["concierge", false, false],
      ["topic-1", false, false],
      ["topic-archived", true, false],
      ["topic-archived-old", true, false],
    ]);
    expect((await app().request("/concierge/chats?status=gone", guardian)).status).toBe(400);
  });

  it("lists all owners' topic chats for guardian and admin, with status independent of scope", async () => {
    const { mainChatIdOf } = await import("../../concierge/main-chat.js");
    const owners = ["guardian", "visitor:acct-ann", "visitor:acct-bob"];
    for (const owner of owners) {
      for (const [id, agent, archived] of [
        [mainChatIdOf(owner), "core:concierge", false],
        [owner + "-topic", "core:concierge", false],
        [owner + "-archived", "core:concierge", true],
        [owner + "-visitor", "core:app-visitor", false],
        [owner + "-task", "core:main", false],
        [owner + "-common", null, false],
      ] as const) {
        await webchatRepo.createSession(
          id,
          id,
          undefined,
          undefined,
          undefined,
          undefined,
          agent,
          "webchat",
          null,
          { ownerKey: owner },
        );
        if (archived) await webchatRepo.archiveSession(id);
      }
    }
    const service = new ConciergeService({
      settingsRepo: { get: async () => null },
      webchatRepo,
      tasks: { repo: { listForConciergeChat: async () => [] } },
      owners: {
        profileOf: async (owner: string) =>
          owner === "visitor:acct-bob"
            ? {
                role: "visitor",
                email: "bob@example.com",
                avatarUrl: "https://pics.example.com/bob",
              }
            : { role: "visitor" },
      },
    } as unknown as ConciergeDeps);
    rs.useFakeTimers();
    rs.setSystemTime(Date.now() + 2_000);
    for (const owner of owners) {
      await webchatRepo.pinSession(owner + "-topic");
      await webchatRepo.addBackendMessage(owner + "-topic", "turn-" + owner, [
        { type: "text", content: "Hello" },
      ]);
    }
    rs.useRealTimers();
    const routes = mount(testDb, service, webchatRepo);
    const ids = async (query: string, actor = guardian) => {
      const response = await routes.request("/concierge/chats" + query, actor);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { chats: { id: string }[] };
      return body.chats.map((chat) => chat.id);
    };
    expect(await ids("")).toEqual(["concierge", "guardian-topic"]);
    expect(await ids("?scope=mine")).toEqual(["concierge", "guardian-topic"]);
    expect((await ids("?scope=all")).sort()).toEqual(
      ["concierge", ...owners.map((owner) => owner + "-topic")].sort(),
    );
    expect((await ids("?scope=all", ann)).sort()).toEqual(
      [mainChatIdOf("visitor:acct-ann"), ...owners.map((owner) => owner + "-topic")].sort(),
    );
    expect(await ids("?scope=mine", ann)).toEqual([
      mainChatIdOf("visitor:acct-ann"),
      "visitor:acct-ann-topic",
    ]);
    expect(await ids("", ann)).toEqual(await ids("?scope=mine", ann));
    expect((await ids("?scope=all&status=archived")).sort()).toEqual(
      owners.map((owner) => owner + "-archived").sort(),
    );
    expect((await ids("?scope=all&status=archived", ann)).sort()).toEqual(
      owners.map((owner) => owner + "-archived").sort(),
    );
    expect(await ids("?scope=mine&status=archived", ann)).toEqual(["visitor:acct-ann-archived"]);
    expect((await ids("?scope=all&status=all", ann)).sort()).toEqual(
      [
        mainChatIdOf("visitor:acct-ann"),
        ...owners.flatMap((owner) => [owner + "-topic", owner + "-archived"]),
      ].sort(),
    );
    expect((await ids("?scope=all&status=all")).sort()).toEqual(
      ["concierge", ...owners.flatMap((owner) => [owner + "-topic", owner + "-archived"])].sort(),
    );
    const listed = (await (
      await routes.request("/concierge/chats?scope=all", guardian)
    ).json()) as {
      chats: {
        id: string;
        unread: number;
        pinnedAt: string | null;
        owner?: string;
        ownerAvatarUrl?: string;
      }[];
      unreadTotal: number;
    };
    expect(listed.unreadTotal).toBe(1);
    expect(listed.chats.find((chat) => chat.id === "guardian-topic")).toMatchObject({
      unread: 1,
      pinnedAt: expect.any(String),
    });
    expect(listed.chats.find((chat) => chat.id === "visitor:acct-ann-topic")).toMatchObject({
      unread: 0,
      pinnedAt: null,
      owner: "visitor:acct-ann",
    });
    expect(listed.chats.find((chat) => chat.id === "guardian-topic")?.owner).toBeUndefined();
    const adminListed = (await (
      await routes.request("/concierge/chats?scope=all", ann)
    ).json()) as typeof listed;
    // A picture comes only with another owner who has one.
    expect(
      adminListed.chats.flatMap((chat) =>
        chat.ownerAvatarUrl ? [[chat.id, chat.owner, chat.ownerAvatarUrl]] : [],
      ),
    ).toEqual([["visitor:acct-bob-topic", "bob@example.com", "https://pics.example.com/bob"]]);
    expect(adminListed.unreadTotal).toBe(1);
    expect(adminListed.chats.find((chat) => chat.id === "visitor:acct-ann-topic")).toMatchObject({
      unread: 1,
      pinnedAt: expect.any(String),
    });
    expect(adminListed.chats.find((chat) => chat.id === "guardian-topic")).toMatchObject({
      unread: 0,
      pinnedAt: null,
      owner: "guardian",
    });
    expect(
      adminListed.chats.find((chat) => chat.id === "visitor:acct-ann-topic")?.owner,
    ).toBeUndefined();
    expect(
      (
        await routes.request(
          "/concierge/chats?scope=all",
          visitorCookie("outsider", "no@example.com"),
        )
      ).status,
    ).toBe(403);
    expect((await routes.request("/concierge/chats?scope=invalid", guardian)).status).toBe(400);
  });

  it("moves a pinned chat among its owner's own pins, in every list after", async () => {
    const { mainChatIdOf } = await import("../../concierge/main-chat.js");
    const chats = [
      ["guardian", mainChatIdOf("guardian")],
      ["guardian", "one"],
      ["guardian", "two"],
      ["guardian", "three"],
      ["guardian", "loose"],
      ["visitor:acct-ann", "ann-pin"],
    ] as const;
    for (const [ownerKey, id] of chats) {
      await webchatRepo.createSession(
        id,
        id,
        undefined,
        undefined,
        undefined,
        undefined,
        "core:concierge",
        "webchat",
        null,
        { ownerKey },
      );
    }
    // Two pinned in the same second, which their times alone cannot order.
    const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));
    await webchatRepo.pinSession("one", { now: at(9) });
    await webchatRepo.pinSession("two", { now: at(5) });
    await webchatRepo.pinSession("three", { now: at(5) });
    await webchatRepo.pinSession("ann-pin", { now: at(7) });
    const service = new ConciergeService({
      settingsRepo: { get: async () => null },
      webchatRepo,
      tasks: { repo: { listForConciergeChat: async () => [] } },
    } as unknown as ConciergeDeps);
    const routes = mount(testDb, service, webchatRepo);
    const pins = async () => {
      const response = await routes.request("/concierge/chats", guardian);
      const body = (await response.json()) as { chats: { id: string; pinnedAt: string | null }[] };
      return body.chats.filter((chat) => chat.pinnedAt).map((chat) => chat.id);
    };
    const post = async (id: string, body: unknown) =>
      (
        await routes.request(`/concierge/chats/${id}/move-pin`, {
          method: "POST",
          headers: { ...guardian.headers, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      ).status;
    const move = (id: string, direction: unknown) => post(id, { direction });
    const place = (id: string, after: unknown) => post(id, { after });
    const [first, second, third] = await pins();
    expect(first).toBe("one");
    expect(await move(third, "up")).toBe(204);
    expect(await pins()).toEqual([first, third, second]);
    expect(await move(first, "down")).toBe(204);
    expect(await pins()).toEqual([third, first, second]);
    expect(await move(third, "up")).toBe(204);
    expect(await pins()).toEqual([third, first, second]);
    // A chat not pinned, another owner's pin, and a direction there is not.
    expect(await move("loose", "up")).toBe(404);
    expect(await move("ann-pin", "up")).toBe(404);
    expect(await move("two", "sideways")).toBe(400);
    // Several places at once, under another pin or to the top.
    expect(await place(third, second)).toBe(204);
    expect(await pins()).toEqual([first, second, third]);
    expect(await place(third, null)).toBe(204);
    expect(await pins()).toEqual([third, first, second]);
    for (const after of ["loose", "ann-pin"]) expect(await place(third, after)).toBe(404);
    expect(await place(third, 2)).toBe(400);
    expect(await pins()).toEqual([third, first, second]);
    // The next chat pinned still goes on top.
    await webchatRepo.pinSession("loose");
    expect(await pins()).toEqual(["loose", third, first, second]);
  });

  it("starts a topic chat by name, and refuses one with no name", async () => {
    const post = (body: unknown) =>
      app().request("/concierge/chats", {
        method: "POST",
        headers: { ...guardian.headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const made = await post({ name: " Trips " });
    expect(made.status).toBe(201);
    await expect(made.json()).resolves.toEqual({
      id: "topic-2",
      name: "Trips",
      main: false,
      unread: 0,
    });
    expect((await post({ name: "  " })).status).toBe(400);
    // No name: an untitled chat, which its first message names.
    expect((await post({})).status).toBe(201);
    expect(started).toEqual([" Trips ", undefined]);
  });

  it("starts a topic chat with the working folders its blank page picked, and says why one is refused", async () => {
    const post = (body: unknown) =>
      app().request("/concierge/chats", {
        method: "POST",
        headers: { ...guardian.headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const picked = [{ kind: "project", path: "rome" }];
    expect((await post({ workingFolders: picked })).status).toBe(201);
    expect(folders).toEqual([picked]);
    const refused = await post({
      workingFolders: [...picked, { kind: "device", deviceId: "mac-1", path: "/code" }],
    });
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toEqual({
      error: "workingFolders[1]: the device is offline",
      code: "invalid",
    });
    expect(started).toEqual([undefined]);
  });

  it("starts an app chat with a running app that has a page, and refuses any other app", async () => {
    const post = (body: unknown) =>
      app().request("/concierge/chats", {
        method: "POST",
        headers: { ...guardian.headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const made = await post({ appId: "weather" });
    expect(made.status).toBe(201);
    await expect(made.json()).resolves.toEqual({
      id: "topic-2",
      name: "",
      main: false,
      appId: "weather",
      unread: 0,
    });
    for (const appId of ["notes", "old", "gone", 7]) {
      expect((await post({ appId })).status, String(appId)).toBe(400);
    }
    expect(startedApps).toEqual(["weather"]);
  });

  it("opens the caller's app main chat: a new one first, then the same one with its unread count", async () => {
    const post = (body: unknown) =>
      app().request("/concierge/chats", {
        method: "POST",
        headers: { ...guardian.headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const made = await post({ appId: "weather", main: true, name: "Ignored" });
    expect(made.status).toBe(201);
    const chat = {
      id: "app-weather",
      name: "Weather",
      main: false,
      appId: "weather",
      appMain: true,
    };
    await expect(made.json()).resolves.toEqual({ ...chat, unread: 0 });
    // A reply a second after it was opened is unread.
    rs.useFakeTimers();
    rs.setSystemTime(new Date("2029-01-01T00:00:00.000Z"));
    await webchatRepo.createSession("app-weather", "Weather");
    rs.setSystemTime(new Date("2029-01-01T00:00:01.000Z"));
    await webchatRepo.addBackendMessage("app-weather", "turn-1", [
      { type: "text", content: "Hi." },
    ]);
    rs.useRealTimers();
    const again = await post({ appId: "weather", main: true });
    expect(again.status).toBe(200);
    await expect(again.json()).resolves.toEqual({ ...chat, unread: 1 });
    // Only an app with a page has one, and `main` names no chat without an app.
    expect((await post({ appId: "notes", main: true })).status).toBe(400);
    expect((await post({ main: true })).status).toBe(400);
    expect(startedApps).toEqual([]);
  });
});

describe("GET /concierge/chats/:chatId/follows-and-tasks", () => {
  let testDb: TestDb;
  const asked: [string, string][] = [];
  // The topic chats and their owners, archived ones included: the service
  // answers for those as for the others.
  const topics = new Map([
    ["topic-1", "guardian"],
    ["archived-topic", "guardian"],
    ["ann-topic", "visitor:acct-ann"],
  ]);
  const app = () =>
    mount(
      testDb,
      {
        ownerOfTopicChat: async (id: string) => topics.get(id) ?? null,
        followsAndTasksOf: async (id: string, owner: string) => {
          asked.push([id, owner]);
          return {
            follows: [{ source: "github", label: "GitHub", target: "acme/widgets" }],
            openTasks: [{ id: "t-1", title: "Fix login", sessionId: "task-1" }],
            movedFollows: [{ source: "gmail", label: "Gmail", target: "me@example.com" }],
          };
        },
      } as unknown as ConciergeService,
      new ChatsWebChatRepository(testDb.db),
    );
  beforeEach(() => {
    testDb = createTestDb();
    asked.length = 0;
  });
  afterEach(() => testDb.close());

  it("answers a topic chat's follows, open tasks and moved follows, without the task chat", async () => {
    const res = await app().request("/concierge/chats/topic-1/follows-and-tasks", guardian);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      follows: [{ source: "github", label: "GitHub", target: "acme/widgets" }],
      openTasks: [{ id: "t-1", title: "Fix login" }],
      movedFollows: [{ source: "gmail", label: "Gmail", target: "me@example.com" }],
    });
    expect(asked).toEqual([["topic-1", "guardian"]]);
  });

  it("answers for an archived topic chat, whose unarchive reads the follows its archive moved", async () => {
    const res = await app().request("/concierge/chats/archived-topic/follows-and-tasks", guardian);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      movedFollows: [{ source: "gmail", label: "Gmail", target: "me@example.com" }],
    });
    expect(asked).toEqual([["archived-topic", "guardian"]]);
  });

  it("answers 404 for the main chat and a chat that is not there, and answers every member for a topic chat", async () => {
    const get = (id: string, who: object = guardian) =>
      app().request(`/concierge/chats/${id}/follows-and-tasks`, who);
    expect((await get("concierge")).status).toBe(404);
    expect((await get("nope")).status).toBe(404);
    expect(asked).toEqual([]);
    expect((await get("ann-topic")).status).toBe(200);
    expect((await get("topic-1", ann)).status).toBe(200);
    // Each moves to its owner's main chat, whoever asks.
    expect(asked).toEqual([
      ["ann-topic", "visitor:acct-ann"],
      ["topic-1", "guardian"],
    ]);
    expect((await get("topic-1", { headers: {} })).status).toBe(401);
  });
});

describe("/concierge/chats/:chatId/settings", () => {
  let testDb: TestDb;
  const updates: [string, string, unknown][] = [];
  const chats: Record<string, { name: string; archived: boolean; main: boolean }> = {
    concierge: { name: "Main chat", archived: false, main: true },
    "topic-1": { name: "Rome", archived: false, main: false },
    archived: { name: "Rome", archived: true, main: false },
  };
  const service = () =>
    ({
      ownerOfConciergeChat: async (id: string) => (chats[id] ? "guardian" : null),
      owners: { profileOf: async () => ({ name: "Eric", email: "eric@example.com" }) },
      chatSettings: async (id: string) =>
        chats[id]
          ? {
              name: chats[id].name,
              workingFolders: [{ kind: "project", path: "rome" }],
              memory: { path: `memory/chats/${id}.md`, content: memory },
              main: chats[id].main,
              archived: chats[id].archived,
            }
          : null,
      updateChatSettings: async (id: string, owner: string, update: unknown) => {
        updates.push([id, owner, update]);
        if (id === "archived") throw new ChatSettingsError("archived", "archived");
        const { workingFolders, name } = update as { workingFolders?: unknown; name?: unknown };
        if (chats[id]?.main && name !== undefined) {
          throw new ChatSettingsError("The main chat keeps its name", "invalid");
        }
        if (Array.isArray(workingFolders) && workingFolders.length > 1) {
          throw new ChatSettingsError("workingFolders[1]: the device is offline", "invalid");
        }
        return {
          name: chats[id]?.name ?? "",
          workingFolders: workingFolders ?? [],
          memory: { path: `memory/chats/${id}.md`, content: memory },
        };
      },
    }) as unknown as ConciergeService;
  const app = () => mount(testDb, service(), new ChatsWebChatRepository(testDb.db));
  let memory = "";
  const patch = (id: string, body: unknown, who: object = guardian) =>
    app().request(`/concierge/chats/${id}/settings`, {
      method: "PATCH",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...(who as { headers: object }).headers },
    });
  beforeEach(() => {
    testDb = createTestDb();
    updates.length = 0;
    memory = "- Discuss first.";
  });
  afterEach(() => testDb.close());

  it("answers a Concierge chat's name, working folders and memory, the main chat's included, and 404 for any other chat", async () => {
    for (const [id, name] of [
      ["topic-1", "Rome"],
      ["concierge", "Main chat"],
    ]) {
      const res = await app().request(`/concierge/chats/${id}/settings`, guardian);
      await expect(res.json()).resolves.toEqual({
        name,
        workingFolders: [{ kind: "project", path: "rome" }],
        memory: { path: `memory/chats/${id}.md`, content: "- Discuss first." },
        canEdit: true,
        // What older app builds read: the file as notes they may not change.
        notes: "- Discuss first.",
        decisions: [],
        canChangeInstructions: false,
        // The main chat keeps its name.
        ...(id === "concierge" ? { fixedName: true } : {}),
      });
    }
    expect((await app().request("/concierge/chats/gone/settings", guardian)).status).toBe(404);
  });

  it("tells another member whose chat it is, and that they edit it too", async () => {
    const res = await app().request("/concierge/chats/concierge/settings", ann);
    await expect(res.json()).resolves.toMatchObject({
      canEdit: true,
      owner: "Eric",
    });
    const changed = await patch("topic-1", { workingFolders: [] }, ann);
    await expect(changed.json()).resolves.toMatchObject({ canEdit: true, owner: "Eric" });
    // The owner's own read names nobody.
    const own = await app().request("/concierge/chats/topic-1/settings", guardian);
    expect(((await own.json()) as { owner?: string }).owner).toBeUndefined();
  });

  it("changes them as the chat's owner, whoever asks, and says why a change is refused", async () => {
    const ok = await patch("topic-1", { workingFolders: [{ kind: "project", path: "rome" }] }, ann);
    expect(ok.status).toBe(200);
    expect(updates[0]).toEqual([
      "topic-1",
      "guardian",
      {
        name: undefined,
        workingFolders: [{ kind: "project", path: "rome" }],
        expectedWorkingFolders: undefined,
      },
    ]);
    const refused = await patch("topic-1", { workingFolders: [{}, {}] });
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toEqual({
      error: "workingFolders[1]: the device is offline",
      code: "invalid",
    });
    expect((await patch("archived", { name: "x" })).status).toBe(409);
    expect((await patch("gone", { name: "x" })).status).toBe(404);
    expect((await patch("topic-1", [1])).status).toBe(400);
  });

  it("changes the main chat's folders, and refuses a new name", async () => {
    const ok = await patch("concierge", { workingFolders: [] });
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toMatchObject({ name: "Main chat", workingFolders: [] });
    const renamed = await patch("concierge", { name: "Home" });
    expect(renamed.status).toBe(400);
    await expect(renamed.json()).resolves.toEqual({
      error: "The main chat keeps its name",
      code: "invalid",
    });
  });

  it("tells an older app that its instructions were not saved, and saves the rest without them", async () => {
    for (const body of [
      { name: "Trips", notes: "Tell me less.", expectedNotes: "- Discuss first." },
      { removeDecisions: ["d1"] },
    ]) {
      const refused = await patch("topic-1", body);
      expect(refused.status).toBe(400);
      await expect(refused.json()).resolves.toMatchObject({
        error: expect.stringContaining("Nothing was saved"),
        code: "memory_file",
      });
    }
    expect(updates).toEqual([]);
    expect((await patch("topic-1", { name: "Trips" })).status).toBe(200);
  });

  it("cuts the notes older apps read, which refuse to save anything over 2,000 characters", async () => {
    memory = "a".repeat(2_500);
    const res = await app().request("/concierge/chats/topic-1/settings", guardian);
    const settings = (await res.json()) as ConciergeChatSettings;
    expect(settings.memory?.content).toHaveLength(2_500);
    expect(settings.notes).toHaveLength(2_000);
  });

  it("lets no loopback caller, such as an agent's shell, edit them", async () => {
    const asLoopback = (init?: RequestInit) =>
      new Hono()
        .use(
          "*",
          (_c, next) =>
            runWithSessionActor({ kind: "guardian", userId: "guardian-1", via: "loopback" }, next),
          entryStep(["ann@example.com"]),
        )
        .route(
          "/",
          conciergeRoutes({
            concierge: service(),
            webchatRepo: new ChatsWebChatRepository(testDb.db),
          }),
        )
        .request("/concierge/chats/topic-1/settings", init);
    await expect((await asLoopback()).json()).resolves.toMatchObject({ canEdit: false });
    const refused = await asLoopback({
      method: "PATCH",
      body: JSON.stringify({ workingFolders: [] }),
      headers: { "Content-Type": "application/json" },
    });
    expect(refused.status).toBe(403);
    expect(updates).toEqual([]);
  });

  it("changes every setting for another member, as the chat's owner", async () => {
    for (const id of ["topic-1", "concierge"]) {
      const body = { workingFolders: [] };
      expect((await patch(id, body, ann)).status).toBe(200);
      expect(updates.at(-1)).toEqual([id, "guardian", expect.objectContaining(body)]);
    }
    expect((await patch("topic-1", { name: "Mine" }, ann)).status).toBe(200);
    expect(updates).toHaveLength(3);
  });
});

describe("chats on connections", () => {
  let testDb: TestDb;
  let webchatRepo: ChatsWebChatRepository;
  /** A Concierge session ran in chat `chatId`, under its address. */
  const ranConcierge = (chatId: string, key: string) =>
    testDb.db
      .insert(sessions)
      .values({
        id: `session-${chatId}`,
        agentName: "core:concierge",
        channelThreadKey: key,
        chatId,
        createdAt: new Date(),
        lastActiveAt: new Date(),
        status: "active",
      })
      .run();
  const service = () =>
    new ConciergeService({
      settingsRepo: { get: async () => null },
      webchatRepo,
      tasks: { repo: { listForConciergeChat: async () => [] } },
      sessionRepository: { current: async () => null },
      // Discord answers with the Concierge, Slack with main; the old account is gone.
      channelAgentOf: (channel: string) =>
        channel === "discord_app"
          ? "core:concierge"
          : channel === "slack_app"
            ? "core:main"
            : undefined,
      channelAccountOf: (channel: string) =>
        channel === "old_app"
          ? null
          : { platform: channel.replace("_app", ""), connectionKind: channel, connected: true },
    } as unknown as ConciergeDeps);
  let dm: string;
  let thread: string;
  let parent: string;
  let slack: string;
  let old: string;
  let stored: string;
  beforeEach(async () => {
    testDb = createTestDb();
    webchatRepo = new ChatsWebChatRepository(testDb.db);
    const { mainChatIdOf } = await import("../../concierge/main-chat.js");
    for (const owner of ["guardian", "visitor:acct-ann"]) {
      await webchatRepo.createSession(
        mainChatIdOf(owner),
        "Concierge",
        undefined,
        undefined,
        undefined,
        undefined,
        "core:concierge",
        "webchat",
        null,
        { ownerKey: owner },
      );
    }
    dm = (
      await webchatRepo.ensureChannelChat({
        channel: "discord_app",
        threadId: "100",
        threadType: "private",
        agentName: "main",
      })
    ).id;
    // A platform thread's row makes a row for its channel too, where no
    // Concierge session ran.
    thread = (
      await webchatRepo.ensureChannelChat({
        channel: "discord_app",
        threadId: "301",
        parentThreadId: "300",
        threadName: "plans",
        threadType: "group",
        agentName: "main",
      })
    ).id;
    parent = (await webchatRepo.findChatIdByAddress("discord_app", "300")) ?? "";
    slack = (
      await webchatRepo.ensureChannelChat({
        channel: "slack_app",
        threadId: "C1",
        threadName: "general",
        threadType: "group",
        agentName: "main",
      })
    ).id;
    old = (
      await webchatRepo.ensureChannelChat({
        channel: "old_app",
        threadId: "9",
        threadName: "archive",
        threadType: "group",
        agentName: "main",
      })
    ).id;
    ranConcierge(dm, "discord_app:100");
    ranConcierge(thread, "discord_app:301");
    ranConcierge(slack, "slack_app:C1");
    ranConcierge(old, "old_app:9");
    // Gone too, though its row stored the Concierge as its routed agent.
    stored = (
      await webchatRepo.ensureChannelChat({
        channel: "old_app",
        threadId: "10",
        threadName: "ops",
        threadType: "group",
        agentName: "core:concierge",
      })
    ).id;
    ranConcierge(stored, "old_app:10");
  });
  afterEach(() => testDb.close());

  it("lists them only when asked, each a chat a Concierge session ran in", async () => {
    const routes = mount(testDb, service(), webchatRepo);
    const list = async (query: string, actor = guardian) =>
      (
        (await (await routes.request(`/concierge/chats${query}`, actor)).json()) as {
          chats: { id: string; name: string; owner?: string; connection?: unknown }[];
        }
      ).chats;
    expect((await list("")).map((chat) => chat.id)).toEqual(["concierge"]);
    const listed = await list("?includeChannelChats=1");
    expect(parent).not.toBe("");
    // Not the channel row a thread's made, nor a chat Slack's main answers.
    expect(listed.map((chat) => chat.id).sort()).toEqual(
      ["concierge", dm, old, stored, thread].sort(),
    );
    expect(listed.find((chat) => chat.id === stored)).toMatchObject({
      connection: { reachable: false },
    });
    expect(listed.find((chat) => chat.id === dm)).toMatchObject({
      name: "Direct message",
      connection: {
        platform: "discord",
        iconUrl: expect.stringMatching(/^\/service-icons\/brand-discord\.png\?v=/),
        direct: true,
        reachable: true,
      },
    });
    expect(listed.find((chat) => chat.id === thread)).toMatchObject({
      name: "plans",
      connection: { platform: "discord", place: "plans", reachable: true },
    });
    // Its account is gone: it can still be read, and nothing reaches it.
    expect(listed.find((chat) => chat.id === old)).toMatchObject({
      name: "archive",
      connection: { place: "archive", reachable: false },
    });
    // The guardian keeps them: an admin's own list has none, All has them.
    expect((await list("?includeChannelChats=1", ann)).some((chat) => chat.connection)).toBe(false);
    expect(
      (await list("?includeChannelChats=1&scope=all", ann)).find((chat) => chat.id === dm),
    ).toMatchObject({ owner: "guardian" });
  });

  it("lists a member's direct message in their own chats, and in the guardian's All", async () => {
    const routes = mount(testDb, service(), webchatRepo);
    const annDm = (
      await webchatRepo.ensureChannelChat({
        channel: "discord_app",
        threadId: "101",
        threadType: "private",
        agentName: "main",
        owner: "visitor:acct-ann",
      })
    ).id;
    ranConcierge(annDm, "discord_app:101");
    const list = async (query: string, actor = guardian) =>
      (
        (await (await routes.request(`/concierge/chats${query}`, actor)).json()) as {
          chats: { id: string; owner?: string; connection?: unknown }[];
        }
      ).chats;
    const own = (await list("?includeChannelChats=1", ann)).filter((chat) => chat.connection);
    expect(own.map((chat) => chat.id)).toEqual([annDm]);
    expect((await list("?includeChannelChats=1")).some((chat) => chat.id === annDm)).toBe(false);
    expect(
      (await list("?includeChannelChats=1&scope=all")).find((chat) => chat.id === annDm),
    ).toMatchObject({ owner: "visitor:acct-ann" });
  });

  it("names a direct message by the person it is with, everywhere the chat is named", async () => {
    const chatsRepo = new ChatRepository(testDb.db);
    const lines = new MessageRepository(testDb.db);
    const open = async (
      threadId: string,
      other: string,
      said: [account: string, name: string][],
    ) => {
      const { ref } = chatsRepo.start(directMessageKey("discord", "bot", other), "dm", null);
      const { id } = await webchatRepo.ensureChannelChat({
        channel: "discord_app",
        threadId,
        threadType: "private",
        agentName: "main",
        speaker: { chat: ref, accountId: "bot", at: new Date(1000) },
      });
      ranConcierge(id, `discord_app:${threadId}`);
      said.forEach(([account, name], i) => {
        lines.record({
          direction: "toRome",
          place: { chat: ref },
          saidBy: { account: { platform: "discord", id: account }, name },
          key: `${threadId}-${i}`,
          body: { text: "hi" },
          at: new Date(1000 * (i + 1)),
        });
      });
      return id;
    };
    // The latest name they showed, not the first.
    const ana = await open("201", "u-ana", [
      ["u-ana", "Ana"],
      ["u-ana", "Ana Reyes"],
    ]);
    // Rome wrote first and nobody answered: the profile names them.
    const cy = await open("203", "u-cy", []);
    await new AccountProfilesRepository(testDb.db).fromMessage(
      { platform: "discord", id: "u-cy" },
      { displayName: null, handle: "cy", avatarUrl: null },
    );
    // Known by an account id alone.
    const nobody = await open("204", "u-9", [["u-9", "u-9"]]);

    const concierge = service();
    Object.assign(concierge.deps, {
      directMessageNames: (ids: readonly string[]) => directMessageNames(testDb.db, ids),
    });
    const res = await mount(testDb, concierge, webchatRepo).request(
      "/concierge/chats?includeChannelChats=1",
      guardian,
    );
    const { chats } = (await res.json()) as { chats: { id: string; name: string }[] };
    const names = Object.fromEntries(chats.map((chat) => [chat.id, chat.name]));
    expect(names).toMatchObject({
      [ana]: "Ana Reyes",
      [cy]: "cy",
      [nobody]: "Direct message",
      [dm]: "Direct message",
      [thread]: "plans",
    });
    // Its header and its Settings.
    expect((await concierge.conciergeConnectionChat(ana))?.name).toBe("Ana Reyes");
    expect((await concierge.chatSettings(ana, "guardian"))?.name).toBe("Ana Reyes");
  });

  it("puts every one in Channels unless it is pinned", async () => {
    const routes = mount(testDb, service(), webchatRepo);
    await webchatRepo.setConnectionChatPinned(thread, true);
    const res = await routes.request("/concierge/chats?includeChannelChats=1", guardian);
    const { chats } = (await res.json()) as {
      chats: { id: string; older?: true; channels?: true; pinnedAt: string | null }[];
    };
    const marks = Object.fromEntries(
      chats.map((chat) => [chat.id, [chat.channels ?? false, chat.older ?? false]]),
    );
    expect(marks).toEqual({
      concierge: [false, false],
      [thread]: [false, false],
      [dm]: [true, false],
      [old]: [true, false],
      [stored]: [true, false],
    });
    // The pinned one leads the topic chats, as any pinned topic chat.
    expect(chats.map((chat) => chat.id).slice(0, 2)).toEqual(["concierge", thread]);
  });

  it("counts nothing unread in them, on their rows or in the total", async () => {
    const routes = mount(testDb, service(), webchatRepo);
    const counted: string[] = [];
    rs.spyOn(webchatRepo, "countUnreadAgentMessages").mockImplementation(async (id) => {
      counted.push(id);
      return 4;
    });
    const res = await routes.request("/concierge/chats?includeChannelChats=1", guardian);
    const { chats, unreadTotal } = (await res.json()) as {
      chats: { id: string; unread: number; connection?: unknown }[];
      unreadTotal: number;
    };
    expect(chats.filter((chat) => chat.connection).map((chat) => chat.unread)).toEqual([
      0, 0, 0, 0,
    ]);
    expect(chats.find((chat) => chat.id === "concierge")?.unread).toBe(4);
    expect(unreadTotal).toBe(4);
    expect(counted).toEqual(["concierge"]);
  });

  it("reads and changes their settings, never their name", async () => {
    const routes = mount(testDb, service(), webchatRepo);
    const at = `/concierge/chats/${encodeURIComponent(thread)}/settings`;
    await expect((await routes.request(at, guardian)).json()).resolves.toEqual({
      name: "plans",
      workingFolders: [],
      memory: { path: chatMemoryPath(thread), content: "" },
      notes: "",
      decisions: [],
      canEdit: true,
      canChangeInstructions: false,
      fixedName: true,
    });
    const patch = (body: unknown, actor = guardian) =>
      routes.request(at, {
        method: "PATCH",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", ...actor.headers },
      });
    expect((await patch({ name: "Plans" })).status).toBe(400);
    // The team's to edit: a member changes the guardian's, and is told whose it is.
    await expect((await routes.request(at, ann)).json()).resolves.toMatchObject({
      canEdit: true,
      owner: expect.any(String),
    });
    const workingFolders = [{ kind: "project", path: "default" }];
    const changed = await patch({ workingFolders }, ann);
    expect(changed.status).toBe(200);
    await expect(changed.json()).resolves.toMatchObject({ workingFolders, fixedName: true });
    expect((await webchatRepo.getSession(thread))?.workingFolders).toEqual(workingFolders);
    // A chat Slack's main answers, and the row a thread made, have none.
    for (const id of [slack, parent]) {
      expect(
        (await routes.request(`/concierge/chats/${encodeURIComponent(id)}/settings`, guardian))
          .status,
      ).toBe(404);
    }
  });

  it("opens each Concierge turn there with the chat's settings", async () => {
    const concierge = service();
    const header = await concierge.connectionTurnHeader(thread);
    expect(header).toContain(`<working_folders chat="${thread}"/>`);
    expect(await concierge.memoryHeader("core:concierge", thread)).toBe(
      `<chat_memory chat="${thread}" path="${chatMemoryPath(thread)}"/>`,
    );
    expect(await concierge.connectionTurnHeader("concierge")).toBeNull();
  });

  it("runs each turn there on the default's strong model, stored as Rome's choice, as a topic chat's", async () => {
    const concierge = new ConciergeService({
      settingsRepo: { get: async () => null },
      webchatRepo,
      tasks: { repo: { listForConciergeChat: async () => [] } },
      sessionRepository: { current: async () => null },
      defaults: { current: () => "anthropic" },
      accounts: { read: () => ({}) },
    } as unknown as ConciergeDeps);
    const setup = await concierge.connectionTurnSetup(thread);
    expect(setup?.model).toBe(concierge.taskModel("strong"));
    expect(setup?.model).not.toBeNull();
    const row = await webchatRepo.getSession(thread);
    expect(row).toMatchObject({ largeModelSelection: setup?.model, largeModelSelectionBy: "auto" });
    expect(setup?.opening).toContain(`<working_folders chat="${thread}"`);
    // Its owner's pick in Settings stays, whatever the default.
    await webchatRepo.updateSessionLargeModelSelection(thread, "openai/gpt-6.3-astra", "owner");
    expect((await concierge.connectionTurnSetup(thread))?.model).toBe("openai/gpt-6.3-astra");
    // A dashboard chat takes nothing from it.
    expect(await concierge.connectionTurnSetup("concierge")).toBeNull();
  });

  it("previews the model a turn there runs, as its setup picks it, writing nothing", async () => {
    const held = { provider: "anthropic" as "anthropic" | undefined };
    const concierge = new ConciergeService({
      settingsRepo: { get: async () => null },
      webchatRepo,
      tasks: { repo: { listForConciergeChat: async () => [] } },
      sessionRepository: { current: async () => null },
      defaults: { current: () => "openai" },
      accounts: { read: () => ({}) },
      chatProviders: { heldProvider: () => held.provider },
    } as unknown as ConciergeDeps);
    // Kept on Claude when the default moved to ChatGPT: the turn runs Claude's strong model.
    await webchatRepo.updateSessionLargeModelSelection(
      thread,
      "anthropic/claude-opus-5-5[1m]",
      "auto",
    );
    const chat = (await webchatRepo.getSession(thread))!;
    expect(concierge.connectionModel(chat)).toBe(concierge.taskModel("strong", "anthropic"));
    expect(concierge.connectionModel(chat)).toBe(
      (await concierge.connectionTurnSetup(thread))?.model,
    );
    // Its owner's pick cleared: the default's strong model, as the turn runs.
    held.provider = undefined;
    await webchatRepo.updateSessionLargeModelSelection(thread, null, "auto");
    const cleared = (await webchatRepo.getSession(thread))!;
    expect(concierge.connectionModel(cleared)).toBe(concierge.taskModel("strong"));
    expect((await webchatRepo.getSession(thread))?.largeModelSelection).toBeNull();
  });
});

describe("without the Concierge service", () => {
  let testDb: TestDb;
  beforeEach(() => {
    testDb = createTestDb();
  });
  afterEach(() => testDb.close());

  it("404s every route", async () => {
    const app = mount(testDb, undefined, new ChatsWebChatRepository(testDb.db));
    for (const path of ["/concierge/session", "/concierge/chats", "/concierge/connectors"]) {
      expect((await app.request(path, guardian)).status, path).toBe(404);
    }
    const post = await app.request("/concierge/chats", { method: "POST", body: "{}", ...guardian });
    expect(post.status).toBe(404);
  });
});

describe("POST /concierge/chats/:chatId/service-connected", () => {
  let testDb: TestDb;
  const serviceConnected = rs.fn();
  const tells = rs.fn();
  const chatOwners: Record<string, string> = { concierge: "guardian", "topic-1": "guardian" };

  const app = () => {
    const concierge = {
      following: {
        list: async () => ({
          connectors: [
            { service: "mail", state: "working" },
            { service: "code", state: null },
            { service: "chat", state: "broken" },
          ],
          rules: {},
        }),
      },
      ownerOfLiveChat: async (id: string) => chatOwners[id] ?? null,
      serviceConnected,
    } as unknown as ConciergeService;
    return mount(testDb, concierge, {} as ApiDeps["webchatRepo"], undefined, {
      tells,
    } as unknown as ApiDeps["connectionIntros"]);
  };

  const post = (chatId: string, body: unknown, who: object = guardian) =>
    app().request(`/concierge/chats/${chatId}/service-connected`, {
      method: "POST",
      headers: { ...(who as { headers: object }).headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  beforeEach(() => {
    testDb = createTestDb();
    serviceConnected.mockClear();
    tells.mockReset().mockReturnValue(false);
  });

  afterEach(() => testDb.close());

  it("tells the Concierge in that chat of a service that works now", async () => {
    const res = await post("topic-1", { service: "mail" });

    expect(res.status).toBe(202);
    expect(serviceConnected).toHaveBeenCalledWith("topic-1", "mail");
  });

  it.each([
    ["before", [true, false]],
    ["after", [false, true]],
  ])("tells nothing twice when Rome told the chat itself %s the look", async (_when, answers) => {
    for (const answer of answers) tells.mockReturnValueOnce(answer);

    expect((await post("topic-1", { service: "mail" })).status).toBe(202);
    expect(serviceConnected).not.toHaveBeenCalled();
  });

  it.each(["code", "chat", "fax", ""])("refuses %j, which is not working", async (service) => {
    const res = await post("concierge", { service });

    expect(res.status).toBe(409);
    expect(serviceConnected).not.toHaveBeenCalled();
  });

  it("refuses a body that names no service", async () => {
    expect((await post("concierge", {})).status).toBe(409);
    expect(serviceConnected).not.toHaveBeenCalled();
  });

  it("404s a chat that is no Concierge chat", async () => {
    expect((await post("gone", { service: "mail" })).status).toBe(404);
    expect(serviceConnected).not.toHaveBeenCalled();
  });

  it("tells a Concierge of a service any member connected in its chat", async () => {
    expect((await post("concierge", { service: "mail" }, ann)).status).toBe(202);
    expect(serviceConnected).toHaveBeenCalledWith("concierge", "mail");
  });
});
