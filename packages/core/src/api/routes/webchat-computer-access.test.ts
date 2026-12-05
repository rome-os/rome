import { describe, expect, it, rs } from "@rstest/core";
import { computerAccessPartSchema, type ComputerAccessPart } from "@rome/api-types/chat";
import { COMPUTER_CONSENT_EVENT, COMPUTER_CONSENT_SOURCE } from "../../agent/index.js";
import { createWebchatRuntime } from "./webchat.js";
import { ComputerConsentWatcher } from "../../events/computer-consent.js";
import { EventBus } from "../../events/event-bus.js";
import { RESUME_SESSION_ACTION } from "../../routines/defer.js";
import { EventBusTriggerProvider } from "../../routines/event-bus-trigger-provider.js";
import type { Routine } from "../../routines/types.js";
import { createTestDb } from "../../test/db.js";
import { buildTestDeps } from "../../test/helpers.js";
import { asGuardian } from "../../test/signed-in.js";
import { ChatsWebChatRepository } from "../../webchat/chats-webchat-repository.js";
import { createComputerAccessCards } from "../../webchat/computer-access-cards.js";

const watch = { deviceId: "mac", requestId: "request", afterRevision: 1 };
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
  const cards = createComputerAccessCards(messages, devices);
  const card = async () => {
    const rows = await messages.getMessages("chat-1");
    expect(rows).toHaveLength(1);
    return { id: rows[0].id, part: computerAccessPartSchema.parse(JSON.parse(rows[0].content)[0]) };
  };
  const setStatus = (next: typeof status) => {
    status = next;
  };
  return { db, messages, devices, cards, card, setStatus };
}

describe("Computer Use cards", () => {
  it("inserts on activation and rewrites the same message when a recovered wait fires", async () => {
    const { messages, devices, cards, card, setStatus } = await setup();
    const update = rs.fn(async () => {});
    const fire = rs.fn(async () => {});
    const providerFor = (observe: typeof cards.observe) =>
      new EventBusTriggerProvider(
        new EventBus(),
        { update },
        new ComputerConsentWatcher(devices),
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

    const recovered = createComputerAccessCards(messages, devices);
    await recovered.observe("chat-1", "consent-wait", watch);
    expect(await card()).toMatchObject({ id, part: { status: "pending_consent" } });
    expect(updated).not.toHaveBeenCalled();

    setStatus(permissions);
    const observeRecovered = rs.fn(recovered.observe);
    const afterRestart = providerFor(observeRecovered);
    try {
      await afterRestart.activate(routine(), fire);
      await rs.waitFor(async () =>
        expect((await card()).part.status).toBe("needs_system_permission"),
      );
      expect(await card()).toMatchObject({ id, part: { revision: 2, guideOpened: true } });
      expect(updated).toHaveBeenCalledWith(expect.objectContaining({ id, sessionId: "chat-1" }));
      expect(update).toHaveBeenCalledWith("consent-wait", { enabled: false });
      expect(fire).toHaveBeenCalledWith({ ...permissions, deviceId: "mac" });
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
      expect(fire).toHaveBeenLastCalledWith({ ...authorized, deviceId: "mac" });
    } finally {
      afterRestart.stop();
    }
  });

  it("settles an expired wait on restart and ignores older host status", async () => {
    const { cards, card, devices, messages } = await setup();
    await cards.observe("chat-1", "consent-wait", watch);
    const { id } = await card();
    const recovered = createComputerAccessCards(messages, devices);
    const fire = rs.fn(async () => {});
    const provider = new EventBusTriggerProvider(
      new EventBus(),
      { update: async () => {} },
      new ComputerConsentWatcher(devices),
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
    asGuardian(routes);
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
      ["mac", "computer.status", { requestId: "request" }],
      ...(stale
        ? []
        : [
            ["mac", "computer.cancel", {}],
            ["mac", "computer.status", { requestId: "request" }],
          ]),
    ]);
    devices.runAction.mockClear();
    expect((await request()).status).toBe(409);
    expect(devices.runAction).not.toHaveBeenCalled();
  });
});
