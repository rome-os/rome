import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { DeviceRunResult } from "../desktops/node-devices.js";
import { EventBusTriggerProvider } from "../routines/event-bus-trigger-provider.js";
import type { Routine } from "../routines/types.js";
import { deferred } from "../test/kit/im/peer.js";
import { ComputerConsentWatcher } from "./computer-consent.js";
import { EventBus } from "./event-bus.js";

const warn = rs.hoisted(() => rs.fn());
rs.mock("../logger.js", () => ({ createLogger: () => ({ warn, info: rs.fn(), error: rs.fn() }) }));

const deviceId = "mac";
const scopeId = "chat:1";
const requestId = "request-a";
const pending = { status: "pending_consent", requestId, revision: 1, expiresInMs: 30_000 };
const permission = {
  ...pending,
  status: "needs_system_permission",
  revision: 2,
  missing: ["accessibility"],
  guideOpened: false,
};
const authorized = { ...pending, status: "authorized", revision: 3 };

function routine(id = "wait", afterRevision?: number, timeout = 60_000): Routine {
  return {
    id,
    name: id,
    enabled: true,
    createdAt: new Date(),
    actionName: "system:resume_session",
    trigger: {
      type: "event-bus",
      once: true,
      eventName: "computer.consent.changed",
      sourcePattern: "rome-node",
      filter: [
        { field: "deviceId", equals: deviceId },
        { field: "scopeId", equals: "chat:1" },
        { field: "requestId", equals: requestId },
      ],
    },
    args: { afterRevision, deadline: new Date(Date.now() + timeout).toISOString() },
  };
}

describe("Computer Use access waits", () => {
  const read =
    rs.fn<
      (ref: { deviceId: string; scopeId?: string; requestId: string }) => Promise<DeviceRunResult>
    >();
  const fire = rs.fn(async (_payload: Record<string, unknown>) => {});
  const published = rs.fn();
  let bus: EventBus;
  let provider: EventBusTriggerProvider;
  beforeEach(() => {
    rs.useFakeTimers();
    read.mockReset().mockResolvedValue({ ok: true, result: pending });
    fire.mockClear();
    published.mockClear();
    warn.mockClear();
    bus = new EventBus();
    bus.subscribe(published);
    provider = new EventBusTriggerProvider(
      bus,
      { update: async () => {} },
      new ComputerConsentWatcher({ status: read }),
    );
  });

  afterEach(() => {
    provider.stop();
    rs.useRealTimers();
  });

  it.each([
    authorized,
    permission,
    ...["consent_denied", "consent_expired", "cancelled"].map((status) => ({
      status,
      requestId,
      revision: 4,
    })),
    { status: "permissions_expired", requestId, revision: 4, missing: ["screen_recording"] },
    { status: "cancelled", requestId, revision: 2, reason: "method_unavailable" },
    { status: "cancelled", requestId, revision: 2, reason: "invalid_helper_bundle" },
    { status: "not_found", requestId },
  ])("delivers an existing $status on registration, once", async (result) => {
    read.mockResolvedValue({ ok: true, result });
    await provider.activate(routine("wait", 1), fire);
    expect(read).toHaveBeenCalledWith({ deviceId, scopeId, requestId }, expect.any(Function));
    await rs.advanceTimersByTimeAsync(0);
    expect(published).not.toHaveBeenCalled();
    expect(fire).toHaveBeenCalledExactlyOnceWith({ ...result, deviceId, scopeId });
    await rs.advanceTimersByTimeAsync(65_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it("keeps malformed status details and credentials out of the wakeup and logs", async () => {
    const requestToken = "private-request";
    const grantToken = "private-grant";
    read
      .mockResolvedValueOnce({
        ok: true,
        result: { ...authorized, missing: grantToken, revision: requestToken },
      })
      .mockResolvedValue({ ok: true, result: { ...authorized, requestToken, grantToken } });
    await provider.activate(routine("wait", 1), fire);
    await rs.advanceTimersByTimeAsync(2_000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(fire).toHaveBeenCalledExactlyOnceWith({ ...authorized, deviceId, scopeId });
    const outputs = JSON.stringify([warn.mock.calls, fire.mock.calls, published.mock.calls]);
    for (const secret of [requestToken, grantToken, "requestToken", "grantToken"])
      expect(outputs).not.toContain(secret);
  });

  it("finishes legacy waits without a device read", async () => {
    const old = routine();
    if (old.trigger.type === "event-bus")
      old.trigger.filter = old.trigger.filter?.filter((f) => f.field !== "scopeId");
    await provider.activate(old, fire);
    await rs.advanceTimersByTimeAsync(0);
    expect(fire).toHaveBeenCalledWith(
      expect.objectContaining({ status: "not_found", requestId, deviceId }),
    );
    expect(read).not.toHaveBeenCalled();
  });

  it("uses the local request id when scoped status omits it", async () => {
    read.mockResolvedValue({ ok: true, result: { status: "not_found" } });
    await provider.activate(routine(), fire);
    await rs.advanceTimersByTimeAsync(0);
    expect(fire).toHaveBeenCalledExactlyOnceWith({
      status: "not_found",
      deviceId,
      scopeId,
      requestId,
    });
  });

  it("polls different scopes independently even when their request ids match", async () => {
    const second = routine("second");
    if (second.trigger.type === "event-bus")
      second.trigger.filter!.find((c) => c.field === "scopeId")!.equals = "chat:2";
    await provider.activate(routine(), fire);
    await provider.activate(second, fire);
    expect(read.mock.calls.map(([ref]) => ref.scopeId)).toEqual(["chat:1", "chat:2"]);
  });

  it("without a revision, waits through pending consent and delivers the first resolved state", async () => {
    await provider.activate(routine(), fire);
    await rs.advanceTimersByTimeAsync(2_000);
    expect(published).not.toHaveBeenCalled();
    read.mockResolvedValue({ ok: true, result: permission });
    await rs.advanceTimersByTimeAsync(2_000);
    expect(fire).toHaveBeenCalledExactlyOnceWith({ deviceId, scopeId, ...permission });
  });

  it("shares an outstanding read and applies each wait's revision to the result", async () => {
    const slow = deferred<DeviceRunResult>();
    read.mockReturnValueOnce(slow.promise).mockResolvedValue({ ok: true, result: permission });
    const second = rs.fn(async () => {});
    await provider.activate(routine("first", 1), fire);
    await provider.activate(routine("second", 2), second);
    await rs.advanceTimersByTimeAsync(8_000);
    expect(read).toHaveBeenCalledTimes(1);
    slow.resolve({ ok: true, result: permission });
    await rs.advanceTimersByTimeAsync(2_000);
    expect(fire).toHaveBeenCalledExactlyOnceWith({ deviceId, scopeId, ...permission });
    expect(published).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    read.mockResolvedValue({ ok: true, result: authorized });
    await rs.advanceTimersByTimeAsync(2_000);
    expect(second).toHaveBeenCalledExactlyOnceWith({ deviceId, scopeId, ...authorized });
  });

  it("delivers each completed poll to existing watches while new watches keep arriving", async () => {
    const first = deferred<DeviceRunResult>();
    const next = deferred<DeviceRunResult>();
    read.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
    const second = rs.fn(async () => {});
    const third = rs.fn(async () => {});
    await provider.activate(routine("first", 1), fire);
    await provider.activate(routine("second", 1), second);
    first.resolve({ ok: true, result: authorized });
    await rs.advanceTimersByTimeAsync(1);
    expect(fire).toHaveBeenCalledExactlyOnceWith({ deviceId, scopeId, ...authorized });
    expect(second).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(2);
    await provider.activate(routine("third", 1), third);
    next.resolve({ ok: true, result: authorized });
    await rs.advanceTimersByTimeAsync(1);
    expect(second).toHaveBeenCalledExactlyOnceWith({ deviceId, scopeId, ...authorized });
    expect(third).not.toHaveBeenCalled();
  });

  it("skips a watch stopped by an earlier callback on the same read", async () => {
    const watcher = new ComputerConsentWatcher({ status: read });
    const params = { deviceId, scopeId, requestId };
    const second = rs.fn();
    const firstWatch = watcher.watch(params, () => secondWatch.stop());
    const secondWatch = watcher.watch(params, second);
    await rs.advanceTimersByTimeAsync(1);
    read.mockResolvedValue({ ok: true, result: authorized });
    await rs.advanceTimersByTimeAsync(2_000);
    expect(second).not.toHaveBeenCalled();
    firstWatch.stop();
  });

  it("retries offline, rejected, and malformed RPC replies without waking another request", async () => {
    read
      .mockResolvedValueOnce({ ok: false, code: "target_unavailable", message: "offline" })
      .mockRejectedValueOnce(new Error("RPC closed"))
      .mockResolvedValueOnce({ ok: true, result: { ...authorized, requestId: "other" } })
      .mockResolvedValueOnce({ ok: true, result: { status: "idle" } })
      .mockResolvedValue({ ok: true, result: authorized });
    await provider.activate(routine("wait", 1), fire);
    await rs.advanceTimersByTimeAsync(7_999);
    expect(fire).not.toHaveBeenCalled();
    await rs.advanceTimersByTimeAsync(1);
    expect(fire).toHaveBeenCalledExactlyOnceWith({ deviceId, scopeId, ...authorized });
  });

  it("warns once per consecutive poll error and warns again after recovery", async () => {
    const offline = { ok: false as const, code: "target_unavailable", message: "offline" };
    read.mockResolvedValue(offline);
    await provider.activate(routine(), fire);
    await rs.advanceTimersByTimeAsync(4_000);
    expect(warn).toHaveBeenCalledTimes(1);
    read.mockResolvedValue({ ...offline, message: "device disconnected" });
    await rs.advanceTimersByTimeAsync(4_000);
    expect(warn).toHaveBeenCalledTimes(2);
    read.mockResolvedValueOnce({ ok: true, result: pending });
    await rs.advanceTimersByTimeAsync(6_000);
    expect(warn).toHaveBeenCalledTimes(3);
    expect(fire).not.toHaveBeenCalled();
  });

  it("wakes at the deadline while offline and stops retrying", async () => {
    read.mockRejectedValue(new Error("offline"));
    await provider.activate(routine("wait", 1, 5_000), fire);
    await rs.advanceTimersByTimeAsync(6_000);
    expect(fire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deadlinePassed: true }));
    const calls = read.mock.calls.length;
    await rs.advanceTimersByTimeAsync(20_000);
    expect(read).toHaveBeenCalledTimes(calls);
    expect(published).not.toHaveBeenCalled();
  });

  it.each(["cancel", "shutdown"])("drops a late RPC reply after %s", async (how) => {
    const slow = deferred<DeviceRunResult>();
    read.mockReturnValue(slow.promise);
    await provider.activate(routine(), fire);
    if (how === "cancel") provider.deactivate("wait");
    else provider.stop();
    slow.resolve({ ok: true, result: authorized });
    await rs.advanceTimersByTimeAsync(70_000);
    expect(published).not.toHaveBeenCalled();
    expect(fire).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("wakes an overdue watch on startup without calling the Mac", async () => {
    const overdue = routine("overdue", 2);
    const deadline = "2001-01-01T00:00:00.000Z";
    overdue.args.deadline = deadline;
    await provider.activate(overdue, fire);
    await rs.advanceTimersByTimeAsync(0);
    expect(fire).toHaveBeenCalledExactlyOnceWith({ deadlinePassed: true, deadline });
    expect(provider.isActive(overdue.id)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it("rechecks a replacement wait after the cancelled wait's in-flight read settles", async () => {
    const slow = deferred<DeviceRunResult>();
    read.mockReturnValueOnce(slow.promise);
    await provider.activate(routine("same", 1), fire);
    await provider.activate(routine("same", 1), fire);
    slow.resolve({ ok: true, result: { status: "not_found", requestId } });
    await rs.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(published).not.toHaveBeenCalled();
    expect(fire).not.toHaveBeenCalled();
    read.mockResolvedValue({ ok: true, result: authorized });
    await rs.advanceTimersByTimeAsync(2_000);
    expect(fire).toHaveBeenCalledExactlyOnceWith({ deviceId, scopeId, ...authorized });
  });
});
