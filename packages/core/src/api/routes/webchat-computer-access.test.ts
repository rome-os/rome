import { describe, expect, it, rs } from "@rstest/core";
import { computerAccessPartSchema, type ComputerAccessPart } from "@rome/api-types/chat";
import { COMPUTER_CONSENT_EVENT, COMPUTER_CONSENT_SOURCE } from "../../agent/index.js";
import { createWebchatRuntime } from "./webchat.js";
import { shareRoutes } from "./share.js";
import { ComputerConsentWatcher } from "../../events/computer-consent.js";
import { EventBus } from "../../events/event-bus.js";
import { RESUME_SESSION_ACTION } from "../../routines/defer.js";
import { EventBusTriggerProvider } from "../../routines/event-bus-trigger-provider.js";
import type { Routine } from "../../routines/types.js";
import { sessions } from "../../db/schema.js";
import { ComputerUseBroker } from "../../connections/device/computer-use-broker.js";
import { createTestDb } from "../../test/db.js";
import { buildTestDeps } from "../../test/helpers.js";
import { runWithSessionActor } from "../../access/session-actor.js";
import { asGuardian } from "../../test/signed-in.js";
import { ChatsWebChatRepository } from "../../webchat/chats-webchat-repository.js";
import { createComputerAccessCards } from "../../webchat/computer-access-cards.js";

const watch = { scopeId: "chat:1", deviceId: "mac", requestId: "request", afterRevision: 1 };
const pending = {
  requestId: watch.requestId,
  status: "pending_consent",
  revision: 1,
  expiresInMs: 60_000,
} as const;
const permissions = {
  ...pending,
  status: "needs_system_permission",
  revision: 2,
  missing: ["screen_recording"],
  guideOpened: true,
} as const;

function routine(deadline = Date.now() + 60_000, afterRevision = watch.afterRevision): Routine {
  return {
    id: "consent-wait",
    name: "Wait for Computer Use",
    enabled: true,
    createdAt: new Date(),
    trigger: {
      type: "event-bus",
      eventName: COMPUTER_CONSENT_EVENT,
      sourcePattern: COMPUTER_CONSENT_SOURCE,
      once: true,
      filter: [
        { field: "deviceId", equals: watch.deviceId },
        { field: "scopeId", equals: "chat:1" },
        { field: "requestId", equals: watch.requestId },
      ],
    },
    actionName: RESUME_SESSION_ACTION,
    args: {
      sessionId: "agent-runtime",
      channel: "webchat",
      threadId: "chat-1",
      deadline: new Date(deadline).toISOString(),
      afterRevision,
    },
  };
}

async function setup() {
  const { db } = createTestDb();
  const messages = new ChatsWebChatRepository(db);
  await messages.createSession("chat-1", "Chat");
  let status: { requestId: string; status: ComputerAccessPart["status"]; revision: number } =
    pending;
  const devices = {
    runAction: rs.fn(async (_deviceId: string, action: string, _args: unknown) => {
      if (action === "computer.cancel") {
        status = { ...pending, status: "cancelled", revision: status.revision + 1 };
      }
      return { ok: true as const, result: status };
    }),
  };
  const broker = {
    cardEligible: rs.fn(() => true),
    status: ({
      deviceId,
      scopeId,
      requestId,
    }: {
      deviceId: string;
      scopeId?: string;
      requestId: string;
    }) => devices.runAction(deviceId, "computer.status", { scopeId, requestId }),
    cancel: (
      chat: string,
      { deviceId, scopeId, requestId }: { deviceId: string; scopeId?: string; requestId: string },
    ) => devices.runAction(deviceId, "computer.cancel", { chat, scopeId, requestId }),
  };
  const cards = createComputerAccessCards(messages, broker);
  const card = async () => {
    const rows = await messages.getMessages("chat-1");
    expect(rows).toHaveLength(1);
    return { id: rows[0].id, part: computerAccessPartSchema.parse(JSON.parse(rows[0].content)[0]) };
  };
  const setStatus = (next: typeof status) => {
    status = next;
  };
  return { db, messages, devices, broker, cards, card, setStatus };
}

describe("Computer Use cards", () => {
  it.each([
    "between operations",
    "before the card write",
  ])("ends a request when its session returns to the original chat %s", async (when) => {
    const { db, close } = createTestDb();
    try {
      const chats = new ChatsWebChatRepository(db);
      await chats.createSession("common", "Common");
      await chats.createSession("topic", "Topic");
      const t = {
        sessionId: "runtime",
        isSubagent: false,
        turnId: () => "turn",
        actor: () => ({ kind: "guardian" }),
        live: () => true,
        source: () => ({ kind: "user" as const }),
        threadContext: () => ({ channel: "webchat", threadId: "common" }),
      };
      const now = new Date();
      db.insert(sessions)
        .values({
          id: t.sessionId,
          chatId: "common",
          agentName: "main",
          status: "active",
          createdAt: now,
          lastActiveAt: now,
        })
        .run();
      const deviceId = "da12e1ce-d154-4b8b-9810-e1df89a034a0";
      const requestId = "ac1c7ae2-71a7-4573-909b-6c0d95504d3a";
      const runAction = rs.fn(async (_device: string, action: string) => {
        const result =
          action === "system.info"
            ? {
                computerUseScopeVersion: 1,
                capabilities: [{ id: "computer_use", connectionId: deviceId }],
              }
            : action === "computer.scoped.request_access"
              ? { requestId, requestToken: "r".repeat(43), status: "pending_consent" }
              : {
                  requestId,
                  grantToken: "g".repeat(43),
                  status: "authorized",
                  revision: 2,
                  expiresInMs: 60000,
                };
        return { ok: true as const, result };
      });
      const broker = new ComputerUseBroker({
        devices: { runAction, observeScreenshot: rs.fn() },
        inlinePng: rs.fn(),
        identity: async () => ({ instanceId: "instance" }),
        exclusiveDashboard: () => true,
        canControl: () => true,
        ownsChat: () => true,
        bindingOfSession: (id) => chats.sessionChatBinding(id),
      });
      const ref = { deviceId, requestId, scopeId: "chat:1" };
      expect(await broker.execute(t, deviceId, "request_access")).toMatchObject(ref);
      const bind = await broker.prepareWait(t, ref);
      bind("wait");
      if (when === "before the card write") {
        const write = chats.writeComputerAccessCard.bind(chats);
        let rebound: Promise<string | null> | undefined;
        rs.spyOn(chats, "writeComputerAccessCard").mockImplementationOnce((...args) => {
          expect(args[1].status).toBe("authorized");
          // recordSessionInChat commits synchronously, even though its caller can await it.
          rebound = chats.recordSessionInChat(t.sessionId, "topic");
          return write(...args);
        });
        await createComputerAccessCards(chats, broker).observe("common", "wait", ref);
        expect(await rebound).toBe("common");
        expect(await chats.getMessages("common")).toEqual([]);
        await chats.recordSessionInChat(t.sessionId, "common");
      } else {
        expect(await broker.execute(t, deviceId, "status", requestId)).toMatchObject({
          status: "authorized",
        });
        await chats.recordSessionInChat(t.sessionId, "topic");
        await chats.recordSessionInChat(t.sessionId, "common");
      }
      runAction.mockClear();
      expect(await broker.execute(t, deviceId, "windows", requestId)).toMatchObject({
        status: "not_found",
      });
      expect(await broker.status(ref)).toMatchObject({ result: { status: "not_found" } });
      expect(runAction).not.toHaveBeenCalled();
      expect(broker.ownsWait("wait", "common", ref)).toBe(false);
    } finally {
      close();
    }
  });

  it("does not insert a new not_found card when the session rebinds before the first write", async () => {
    const { db, close } = createTestDb();
    try {
      const chats = new ChatsWebChatRepository(db);
      await chats.createSession("common", "Common");
      await chats.createSession("topic", "Topic");
      const now = new Date();
      db.insert(sessions)
        .values({
          id: "runtime",
          chatId: "common",
          agentName: "main",
          status: "active",
          createdAt: now,
          lastActiveAt: now,
        })
        .run();
      const ref = {
        deviceId: "da12e1ce-d154-4b8b-9810-e1df89a034a0",
        requestId: "ac1c7ae2-71a7-4573-909b-6c0d95504d3a",
        scopeId: "chat:1",
      };
      const broker = {
        cardEligible: () => chats.sessionChatBinding("runtime")?.version === 0,
        status: async () => ({ ok: true as const, result: { ...ref, status: "not_found" } }),
        cancel: async () => ({ ok: true as const, result: {} }),
      };
      const write = chats.writeComputerAccessCard.bind(chats);
      rs.spyOn(chats, "writeComputerAccessCard").mockImplementationOnce((...args) => {
        expect(args[1].status).toBe("not_found");
        void chats.recordSessionInChat("runtime", "topic");
        void chats.recordSessionInChat("runtime", "common");
        expect(chats.sessionChatBinding("runtime")?.version).toBe(2);
        return write(...args);
      });
      await createComputerAccessCards(chats, broker).observe("common", "wait", ref);
      expect(await chats.getMessages("common")).toEqual([]);
    } finally {
      close();
    }
  });

  it("drops a consent payload if its binding is revoked before the card write", async () => {
    const { messages, broker, cards } = await setup();
    const find = messages.findComputerAccessCard.bind(messages);
    rs.spyOn(messages, "findComputerAccessCard").mockImplementation(async (...args) => {
      broker.cardEligible.mockReturnValue(false);
      return find(...args);
    });
    await cards.observe("chat-1", "consent-wait", watch, permissions);
    expect(await messages.getMessages("chat-1")).toEqual([]);
  });

  it("inserts on activation and rewrites the same message when a recovered wait fires", async () => {
    const { messages, broker, cards, card, setStatus } = await setup();
    const update = rs.fn(async () => {});
    const fire = rs.fn(async () => {});
    const providerFor = (observe: typeof cards.observe) =>
      new EventBusTriggerProvider(
        new EventBus(),
        { update },
        new ComputerConsentWatcher(broker),
        (armed, params, event, isActive) =>
          observe(String(armed.args.threadId), armed.id, params, event, isActive),
      );
    const updated = rs.fn();
    messages.onMessageUpdated(updated);
    const beforeRestart = providerFor(cards.observe);
    await beforeRestart.activate(routine(), fire);
    try {
      await rs.waitFor(async () => expect((await card()).part.status).toBe("pending_consent"));
      expect(fire).not.toHaveBeenCalled();
    } finally {
      beforeRestart.stop();
    }
    const { id } = await card();

    const recovered = createComputerAccessCards(messages, broker);
    await recovered.observe("chat-1", "consent-wait", watch);
    expect(await card()).toMatchObject({ id, part: { status: "pending_consent" } });
    expect(updated).not.toHaveBeenCalled();

    const confidential = {
      ...permissions,
      requestToken: "private-card-request",
      grantToken: "private-card-grant",
    };
    setStatus(confidential);
    const observeRecovered = rs.fn(recovered.observe);
    const afterRestart = providerFor(observeRecovered);
    try {
      await afterRestart.activate(routine(), fire);
      await rs.waitFor(async () =>
        expect((await card()).part.status).toBe("needs_system_permission"),
      );
      expect(await card()).toMatchObject({ id, part: { revision: 2, guideOpened: true } });
      expect(updated).toHaveBeenCalledWith(expect.objectContaining({ id, sessionId: "chat-1" }));
      const published = JSON.stringify([
        await messages.getMessages("chat-1"),
        updated.mock.calls,
        fire.mock.calls,
      ]);
      for (const secret of [
        "requestToken",
        "grantToken",
        confidential.requestToken,
        confidential.grantToken,
      ])
        expect(published).not.toContain(secret);
      expect(update).toHaveBeenCalledWith("consent-wait", { enabled: false });
      expect(fire).toHaveBeenCalledWith({ ...permissions, deviceId: "mac", scopeId: "chat:1" });
      expect(observeRecovered).toHaveBeenNthCalledWith(
        1,
        "chat-1",
        "consent-wait",
        watch,
        undefined,
        expect.any(Function),
      );

      await recovered.observe("chat-1", "consent-wait", watch, pending);
      expect(await card()).toMatchObject({ id, part: { status: "needs_system_permission" } });

      const authorized = { ...pending, status: "authorized", revision: 3 } as const;
      setStatus(authorized);
      await afterRestart.activate(routine(Date.now() + 60_000, 2), fire);
      await rs.waitFor(async () => expect((await card()).part.status).toBe("authorized"));
      expect(await card()).toMatchObject({ id, part: { revision: 3 } });
      expect(fire).toHaveBeenLastCalledWith({ ...authorized, deviceId: "mac", scopeId: "chat:1" });
    } finally {
      afterRestart.stop();
    }
  });

  it("settles an expired wait on restart and ignores older host status", async () => {
    const { cards, card, devices, broker, messages } = await setup();
    await cards.observe("chat-1", "consent-wait", watch);
    const { id } = await card();
    const recovered = createComputerAccessCards(messages, broker);
    const fire = rs.fn(async () => {});
    const provider = new EventBusTriggerProvider(
      new EventBus(),
      { update: async () => {} },
      new ComputerConsentWatcher(broker),
      (armed, params, event, isActive) =>
        recovered.observe(String(armed.args.threadId), armed.id, params, event, isActive),
    );
    try {
      await provider.activate(routine(Date.now() - 1000), fire);
      await rs.waitFor(async () => expect((await card()).part.status).toBe("deadline_passed"));
      expect(fire).toHaveBeenCalledWith(expect.objectContaining({ deadlinePassed: true }));
      expect(devices.runAction).toHaveBeenCalledTimes(1);
      await recovered.observe("chat-1", "consent-wait", watch, { ...pending, revision: 0 });
      expect(await card()).toMatchObject({ id, part: { status: "deadline_passed", revision: 1 } });
    } finally {
      provider.stop();
    }
  });

  it.each([
    undefined,
    0,
  ])("settles the current wait at its deadline (afterRevision: %s)", async (afterRevision) => {
    const { cards, card } = await setup();
    const currentWatch = { ...watch, afterRevision };
    await cards.observe("chat-1", "consent-wait", currentWatch);
    const { id, part } = await card();
    expect(part).toMatchObject({ status: "pending_consent", revision: 1 });

    await cards.observe("chat-1", "consent-wait", currentWatch, { deadlinePassed: true });
    expect(await card()).toMatchObject({ id, part: { status: "deadline_passed", revision: 1 } });
  });

  it.each([
    1, 2,
  ])("restores permission progress when a wait is re-armed after a deadline (previous revision: %s)", async (revision) => {
    const { cards, card, devices, setStatus } = await setup();
    const olderWatch = { ...watch, afterRevision: revision };
    setStatus({ ...pending, revision });
    await cards.observe("chat-1", "earlier-wait", olderWatch);
    const { id } = await card();
    await cards.observe("chat-1", "earlier-wait", olderWatch, { deadlinePassed: true });
    expect(await card()).toMatchObject({ id, part: { status: "deadline_passed", revision } });

    devices.runAction.mockClear();
    setStatus(permissions);
    await cards.observe("chat-1", "later-wait", { ...watch, afterRevision: 2 });
    expect(devices.runAction).toHaveBeenCalledExactlyOnceWith("mac", "computer.status", {
      scopeId: "chat:1",
      requestId: "request",
    });
    expect(await card()).toMatchObject({
      id,
      part: { status: "needs_system_permission", revision: 2 },
    });
  });

  it("keeps newer permission progress when an older wait reaches its deadline", async () => {
    const { cards, card, setStatus } = await setup();
    const newerWatch = { ...watch, afterRevision: permissions.revision };
    const deadline = { deadlinePassed: true };
    await cards.observe("chat-1", "earlier-wait", watch);
    setStatus(permissions);
    await cards.observe("chat-1", "later-wait", newerWatch);
    const { id } = await card();

    await cards.observe("chat-1", "earlier-wait", watch, deadline);
    expect(await card()).toMatchObject({
      id,
      part: { status: "needs_system_permission", revision: 2 },
    });

    await cards.observe("chat-1", "later-wait", newerWatch, deadline);
    expect(await card()).toMatchObject({ id, part: { status: "deadline_passed", revision: 2 } });
  });

  it.each([
    "no new wait",
    "re-deferred",
  ])("refreshes pending permissions at expiry only if the wait was not superseded (%s)", async (outcome) => {
    const { cards, card, devices, setStatus } = await setup();
    rs.useFakeTimers();
    try {
      await cards.observe("chat-1", "first-wait", watch);
      const { id } = await card();
      expect(rs.getTimerCount()).toBe(0);
      await cards.observe("chat-1", "first-wait", watch, permissions);
      expect(await card()).toMatchObject({ id, part: { status: "needs_system_permission" } });
      expect(rs.getTimerCount()).toBe(1);

      if (outcome === "re-deferred") {
        await cards.observe("chat-1", "next-wait", {
          ...watch,
          afterRevision: permissions.revision,
        });
      }
      devices.runAction.mockClear();
      setStatus({ ...permissions, status: "permissions_expired", revision: 3 });
      await rs.advanceTimersByTimeAsync(permissions.expiresInMs);
      expect(devices.runAction).not.toHaveBeenCalled();
      await rs.advanceTimersByTimeAsync(1_000);
      if (outcome === "re-deferred") {
        expect(devices.runAction).not.toHaveBeenCalled();
        expect(await card()).toMatchObject({ id, part: { status: "needs_system_permission" } });
      } else {
        expect(devices.runAction).toHaveBeenCalledExactlyOnceWith("mac", "computer.status", {
          scopeId: "chat:1",
          requestId: "request",
        });
        expect(await card()).toMatchObject({
          id,
          part: { status: "permissions_expired", revision: 3 },
        });
      }
      expect(rs.getTimerCount()).toBe(0);
    } finally {
      rs.useRealTimers();
    }
  });

  it.each([
    "recovered",
    "deactivated",
    "card exists",
  ])("retries the activation read only while needed (%s)", async (outcome) => {
    const { cards, card, messages, devices } = await setup();
    devices.runAction.mockRejectedValueOnce(new Error("Mac temporarily unavailable"));
    rs.useFakeTimers();
    let active = true;
    try {
      const read = cards.observe("chat-1", "consent-wait", watch, undefined, () => active);
      // Record a rejection immediately so the runner can report it after the clock advances.
      void read.catch(() => {});
      await rs.advanceTimersByTimeAsync(0);
      expect(devices.runAction).toHaveBeenCalledTimes(1);

      if (outcome === "deactivated") active = false;
      if (outcome === "card exists") await cards.observe("chat-1", "consent-wait", watch, pending);
      await rs.advanceTimersByTimeAsync(10_000);
      await read;

      expect(devices.runAction).toHaveBeenCalledTimes(outcome === "recovered" ? 2 : 1);
      if (outcome === "deactivated") expect(await messages.getMessages("chat-1")).toEqual([]);
      else expect((await card()).part).toMatchObject({ status: "pending_consent", revision: 1 });
    } finally {
      rs.useRealTimers();
    }
  });

  it.each([
    "pending_consent",
    "needs_system_permission",
    "authorized",
  ] as const)("only cancels a still-pending request (host: %s)", async (hostStatus) => {
    const { db, messages, devices, cards, card, setStatus } = await setup();
    await cards.observe("chat-1", "consent-wait", watch);
    const { id } = await card();
    const deps = await buildTestDeps(db);
    const { routes } = createWebchatRuntime({
      ...deps,
      webchatRepo: messages,
      computerAccessCards: cards,
    });
    const request = (chat = "chat-1") =>
      routes.request(`/chat/sessions/${chat}/computer-access/${id}/cancel`, { method: "POST" });
    expect((await request()).status).toBe(403);
    asGuardian(routes);
    expect(
      (
        await runWithSessionActor(
          { kind: "visitor", accountId: "member", email: "member@example.com" },
          () => request(),
        )
      ).status,
    ).toBe(403);
    await messages.createSession("other-chat", "Other chat");
    expect((await request("other-chat")).status).toBe(404);
    setStatus({ ...pending, status: hostStatus, revision: 2 });
    devices.runAction.mockClear();
    const stale = hostStatus === "authorized";
    expect((await request()).status).toBe(stale ? 409 : 204);
    expect(await card()).toMatchObject({
      id,
      part: { status: stale ? "authorized" : "cancelled" },
    });
    expect(devices.runAction.mock.calls).toEqual([
      ["mac", "computer.status", { scopeId: "chat:1", requestId: "request" }],
      ...(stale
        ? []
        : [
            ["mac", "computer.cancel", { chat: "chat-1", scopeId: "chat:1", requestId: "request" }],
            ["mac", "computer.status", { scopeId: "chat:1", requestId: "request" }],
          ]),
    ]);
    devices.runAction.mockClear();
    expect((await request()).status).toBe(409);
    expect(devices.runAction).not.toHaveBeenCalled();
  });
});

// Only the guardian reading the chat that asked learns how a Computer Use
// approval went (#3108). The card is a message of that chat, so every reader of
// the chat's history or of a share gets it, and each gets the card the rule allows.
describe("Who reads a Computer Use card", () => {
  const private_ = [
    "private-mac",
    "private-request",
    "screen_recording",
    "needs_system_permission",
  ];
  const member = { kind: "visitor" as const, accountId: "member", email: "member@example.com" };

  async function chatWithCard() {
    const { db } = createTestDb();
    const deps = await buildTestDeps(db);
    const messages = new ChatsWebChatRepository(db);
    await messages.createSession("mac-access", "Mac access");
    const card: ComputerAccessPart = {
      type: "computer_access",
      deviceId: "private-mac",
      requestId: "private-request",
      status: "needs_system_permission",
      missing: ["screen_recording"],
      guideOpened: true,
      revision: 2,
    };
    expect(messages.writeComputerAccessCard("mac-access", card, undefined, () => true)).toBe(true);
    const { routes } = createWebchatRuntime({ ...deps, webchatRepo: messages });
    asGuardian(routes);
    return { deps: { ...deps, webchatRepo: messages }, messages, routes };
  }

  const read = async (response: Response | Promise<Response>) => {
    const res = await response;
    expect(res.status).toBeLessThan(300);
    return JSON.stringify(await res.json());
  };

  it("shows a member invited after the approval only the hidden card in the chat's history", async () => {
    const { routes } = await chatWithCard();
    const paths = ["/sessions/mac-access/messages", "/sessions/mac-access/messages?limit=20"];
    for (const path of paths) {
      const guardian = await read(routes.request(path));
      for (const value of private_) expect(guardian).toContain(value);

      const seen = await read(runWithSessionActor(member, () => routes.request(path)));
      for (const value of private_) expect(seen).not.toContain(value);
      expect(seen).toContain(String.raw`\"hidden\":true`);
    }
  });

  it("leaves how the approval went out of a share of the card's turn", async () => {
    const { deps, messages, routes } = await chatWithCard();
    const [row] = await messages.getMessages("mac-access");
    expect(row.turnId).toBeTruthy();
    const shared = (await (
      await routes.request("/chat/sessions/mac-access/share", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ turnIds: [row.turnId] }),
      })
    ).json()) as { id: string };
    const stored = await messages.getSharedChat(shared.id);
    for (const value of private_) expect(stored?.snapshot).not.toContain(value);
    expect(stored?.snapshot).toContain(String.raw`\"hidden\":true`);

    // A snapshot taken before cards were hidden is served without them too.
    await messages.createSharedChat({
      id: "older-share",
      sessionId: "mac-access",
      title: "Mac access",
      snapshot: JSON.stringify({
        mainSessionId: "mac-access",
        messages: [{ ...row, createdAt: row.createdAt.toISOString() }],
        traces: {},
      }),
      layout: "[]",
      projectPath: null,
    });
    const served = await read(shareRoutes(deps as never).request("/share/older-share"));
    for (const value of private_) expect(served).not.toContain(value);
    expect(served).toContain(String.raw`\"hidden\":true`);
  });
});
