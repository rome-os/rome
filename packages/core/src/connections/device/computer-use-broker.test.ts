import { deferred } from "../../test/kit/im/peer.js";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { describe, it, expect, rs } from "@rstest/core";
import sharp from "sharp";
import { ComputerUseBroker, computerUseTurn } from "./computer-use-broker.js";
import { useComputer, type DeviceToolDeps } from "./agent-tools.js";
import { callTool } from "../../apps/actions/agent-tool-contract.js";
import { createNodeDevicesService, type DeviceRunResult } from "../../desktops/node-devices.js";

const frame = Symbol("testFrame");
const requestToken = "r".repeat(43);
const grantToken = "g".repeat(43);
const info = {
  computerUseScopeVersion: 1,
  capabilities: [{ id: "computer_use", connectionId: "b201d28a-3af3-4927-a3dc-184c44bfb4bb" }],
};
const requestId = "ac1c7ae2-71a7-4573-909b-6c0d95504d3a";
const deviceId = "da12e1ce-d154-4b8b-9810-e1df89a034a0";
type Turn = NonNullable<Parameters<ComputerUseBroker["execute"]>[0]>;
function turn(id: string): Turn {
  return {
    sessionId: id,
    turnId: () => "turn",
    actor: () => ({ kind: "guardian" }),
    live: () => true,
    source: () => ({ kind: "user" }),
    isSubagent: false,
    threadContext: () => ({ channel: "webchat", threadId: id }),
  };
}

function fixture() {
  const chats = [
    "common",
    "topic",
    "fork",
    "task",
    "concierge",
    "visitor",
    "telegram",
    "group",
    "unpromoted",
  ].map((id, i) => ({
    id,
    name: "語".repeat(100),
    type: id === "unpromoted" ? "fork" : ["telegram", "group"].includes(id) ? "channel" : "webchat",
    chatId: id === "unpromoted" ? null : i + 1,
    ownerKey: id === "visitor" ? "visitor:member" : null,
  }));
  const getBinding = (id: string) => {
    const chat = chats.find((c) => c.id === id);
    return chat ? { chat, version: 0 } : null;
  };
  const readMembers = rs.fn(() => false);
  let occupied: unknown;
  const runAction = rs.fn(
    async (_dev: string, op: string, input: unknown): Promise<DeviceRunResult> => {
      const args = input as Record<string, unknown>;
      const scope = (args.scope as { scopeId?: string })?.scopeId;
      if (op === "system.info") return { ok: true, result: info };
      if (op === "computer.scoped.request_access") {
        if (occupied) return { ok: true, result: { status: "busy" } };
        occupied = scope;
        return {
          ok: true,
          result: {
            status: "pending_consent",
            requestId,
            revision: 1,
            expiresInMs: 30000,
            requestToken,
          },
        };
      }
      if (op === "computer.scoped.status") {
        expect(args).toMatchObject({ requestId, requestToken, scope: { scopeId: occupied } });
        return {
          ok: true,
          result: { status: "authorized", requestId, revision: 2, expiresInMs: 30000, grantToken },
        };
      }
      if (op === "computer.scoped.cancel") {
        expect(args).toMatchObject({ requestId, requestToken, scope: { scopeId: occupied } });
        occupied = undefined;
        return { ok: true, result: { stop: "stop_confirmed" } };
      }
      expect(args).toMatchObject({ grantToken, scope: { scopeId: occupied } });
      return {
        ok: true,
        result: { windows: [], nested: { grantToken, requestToken }, title: grantToken },
      };
    },
  );
  const observeScreenshot = rs.fn(
    async (): Promise<DeviceRunResult> => ({ ok: true, result: { binding: "bound" } }),
  );
  const deps = {
    inlinePng: (bytes: Uint8Array) => ({ [frame]: bytes }),
    devices: { runAction, observeScreenshot },
    bindingOfSession: rs.fn(getBinding),
    getBinding,
    exclusiveDashboard: () => !readMembers(),
    ownsChat: (chat: { ownerKey?: string | null }) =>
      !chat.ownerKey || chat.ownerKey === "guardian",
    canControl: (actor: { kind: string } | undefined) => actor?.kind === "guardian",
    identity: async () => ({ instanceId: "cloud", hostedSlug: "home" }),
  };
  const broker = new ComputerUseBroker(deps);
  const tool = (t: Turn, operation: string, args: Record<string, unknown> = {}) =>
    computerUseTurn.run(t, () =>
      callTool(useComputer, { computerUse: broker } as DeviceToolDeps, {
        deviceId,
        operation,
        ...args,
      }),
    );
  return { broker, dev: runAction, tool, readMembers, observeScreenshot, deps };
}

describe("chat-scoped Computer Use", () => {
  it.each([
    "visitor",
    "telegram",
    "group",
    "unpromoted",
    "missing",
    "shared Concierge",
    "mixed",
    "not live",
    "agent",
    "other system",
    "different thread",
  ])("refuses %s without contacting the Mac", async (scenario) => {
    const f = fixture();
    const t = turn(
      scenario === "shared Concierge"
        ? "concierge"
        : ["mixed", "not live", "agent", "other system", "different thread"].includes(scenario)
          ? "common"
          : scenario,
    );
    if (scenario === "shared Concierge") f.readMembers.mockReturnValue(true);
    if (scenario === "mixed") t.actor = () => undefined;
    if (scenario === "not live") t.live = () => false;
    if (scenario === "agent") Object.assign(t, { isSubagent: true });
    if (scenario === "other system") {
      await f.tool(t, "request_access");
      f.dev.mockClear();
      t.source = () => ({ kind: "system" });
      expect(await f.tool(t, "status", { requestId })).toMatchObject({
        data: { status: "forbidden" },
      });
    }
    if (scenario === "different thread")
      t.threadContext = () => ({ channel: "webchat", threadId: "task" });
    expect(await f.tool(t, "request_access")).toMatchObject({ data: { status: "forbidden" } });
    expect(f.dev).not.toHaveBeenCalled();
  });

  it("only releases a grant to calls for the same chat, including after defer", async () => {
    const f = fixture(),
      a = turn("common"),
      b = turn("topic");
    const ref = { deviceId, scopeId: "chat:1", requestId };
    const start = await f.tool(a, "request_access");
    expect(start).toMatchObject({ data: { ...ref, status: "pending_consent" } });
    const args = f.dev.mock.calls[1][2] as { scope: { chatName: string } };
    expect(args.scope).toMatchObject({ instanceId: "cloud", instanceName: "home" });
    expect(args.scope.chatName).toBe("語".repeat(85));
    expect(await f.tool(b, "request_access")).toMatchObject({ data: { status: "busy" } });
    const before = f.dev.mock.calls.length;
    for (const operation of ["windows", "cancel", "status"])
      expect(await f.tool(b, operation, { requestId })).toMatchObject({
        data: { status: "not_found" },
      });
    expect(f.dev).toHaveBeenCalledTimes(before);
    await expect(f.broker.prepareWait(b, ref)).rejects.toThrow();
    const bind = await f.broker.prepareWait(a, ref);
    bind("wait");
    const resume = { ...a, source: () => ({ kind: "system" as const, routineId: "wait" }) };
    expect(await f.tool(resume, "request_access")).toMatchObject({ data: { status: "forbidden" } });
    const other = { ...a, source: () => ({ kind: "system" as const, routineId: "another" }) };
    expect(await f.tool(other, "windows", { requestId })).toMatchObject({
      data: { status: "not_found" },
    });
    const snapshots = await Promise.all([
      f.broker.status(ref),
      f.broker.status(ref),
      f.tool(resume, "status", { requestId }),
    ]);
    const windows = await f.tool(resume, "windows", { requestId });
    expect(windows).toMatchObject({ data: { windows: [], scopeId: ref.scopeId } });
    const seen = JSON.stringify([start, snapshots, windows]);
    for (const secret of [requestToken, grantToken, "requestToken", "grantToken"])
      expect(seen).not.toContain(secret);
    expect(
      await f.tool(resume, "observe", {
        requestId,
        arguments: { binding: "bound", screenshot: true },
      }),
    ).toMatchObject({ data: { binding: "bound" } });
    expect(f.observeScreenshot).toHaveBeenCalledWith(
      deviceId,
      expect.objectContaining({ grantToken, scope: { ...args.scope } }),
    );
    expect(await new ComputerUseBroker(f.deps).status(ref)).toMatchObject({
      result: { status: "not_found", requestId },
    });
    f.readMembers.mockReturnValue(true);
    const calls = f.dev.mock.calls.length;
    expect(await f.tool(resume, "act", { requestId })).toMatchObject({
      data: { status: "forbidden" },
    });
    expect(await f.broker.status(ref)).toMatchObject({ result: { status: "not_found" } });
    expect(f.dev).toHaveBeenCalledTimes(calls);
  });

  it.each([
    "tool",
    "routine",
    "watch",
    "card status",
    "card cancel",
  ] as const)("rechecks %s eligibility before sending credentials", async (caller) => {
    const f = fixture();
    const t = turn("common");
    const ref = { deviceId, scopeId: "chat:1", requestId };
    await f.tool(t, "request_access");
    (await f.broker.prepareWait(t, ref))("wait");
    if (caller === "routine") t.source = () => ({ kind: "system", routineId: "wait" });
    f.dev.mockClear();
    let watching = true;
    if (caller === "tool") t.live = () => false;
    else if (caller === "routine") f.broker.revokeWait("wait");
    else if (caller === "watch") watching = false;
    else f.readMembers.mockReturnValue(true);
    const result =
      caller === "card cancel"
        ? f.broker.cancel("common", ref)
        : caller === "card status" || caller === "watch"
          ? f.broker.status(ref, () => watching)
          : f.broker.execute(t, deviceId, "status", requestId);
    expect(await result).toMatchObject(
      caller === "tool"
        ? { status: "forbidden" }
        : caller === "routine"
          ? { status: "not_found" }
          : { result: { status: "not_found" } },
    );
    expect(f.dev).not.toHaveBeenCalled();
  });

  it.each([
    "between operations",
    "before the reply",
  ] as const)("ends the request when its session changes chats %s", async (when) => {
    const f = fixture();
    const t = turn("common");
    const ref = { deviceId, scopeId: "chat:1", requestId };
    await f.tool(t, "request_access");
    await f.tool(t, "status", { requestId });
    const rebind = () =>
      f.deps.bindingOfSession.mockImplementation(() => f.deps.getBinding("topic"));
    f.dev.mockClear();
    if (when === "between operations") {
      rebind();
      t.threadContext = () => ({ channel: "webchat", threadId: "topic" });
    } else {
      f.observeScreenshot.mockImplementationOnce(async () => {
        rebind();
        return { ok: true, result: { binding: "bound" }, png: Uint8Array.of(1) };
      });
    }
    const result = await f.tool(t, "observe", {
      requestId,
      arguments: { binding: "bound", screenshot: true },
    });
    expect(result).toMatchObject({ data: { status: "not_found" } });
    expect(f.observeScreenshot).toHaveBeenCalledTimes(when === "before the reply" ? 1 : 0);
    expect(f.dev).not.toHaveBeenCalled();
    f.deps.bindingOfSession.mockImplementation(f.deps.getBinding);
    expect(await f.broker.status(ref)).toMatchObject({ result: { status: "not_found" } });
  });

  it("checks the calling session when another session in the same chat holds the grant", async () => {
    const f = fixture();
    const t = turn("common");
    await f.tool(t, "request_access");
    await f.tool(t, "status", { requestId });
    let otherChat = "common";
    f.deps.bindingOfSession.mockImplementation((id) =>
      f.deps.getBinding(id === "other" ? otherChat : id),
    );
    f.dev.mockClear().mockImplementationOnce(async () => {
      otherChat = "topic";
      return { ok: true, result: { windows: [] } };
    });
    expect(await f.tool({ ...t, sessionId: "other" }, "windows", { requestId })).toMatchObject({
      data: { status: "not_found" },
    });
    expect(f.dev.mock.calls.map(([, op]) => op)).toEqual(["computer.scoped.windows"]);
    f.dev.mockClear();
    expect(await f.tool(t, "windows", { requestId })).toMatchObject({
      data: { status: "not_found" },
    });
    expect(f.dev).not.toHaveBeenCalled();
  });

  it.each([
    "request access",
    "card status",
    "card cancel",
  ] as const)("checks the stored session binding before %s contacts the Mac", async (operation) => {
    const f = fixture();
    const t = turn("common");
    const ref = { deviceId, scopeId: "chat:1", requestId };
    if (operation === "request access") {
      f.dev.mockImplementationOnce(async () => {
        f.deps.bindingOfSession.mockImplementation(() => f.deps.getBinding("topic"));
        return { ok: true, result: info };
      });
      expect(await f.tool(t, "request_access")).toMatchObject({ data: { status: "forbidden" } });
      expect(f.dev.mock.calls.map(([, op]) => op)).toEqual(["system.info"]);
    } else {
      await f.tool(t, "request_access");
      f.dev.mockClear();
      f.deps.bindingOfSession.mockImplementation(() => f.deps.getBinding("topic"));
      const reply =
        operation === "card status" ? f.broker.status(ref) : f.broker.cancel("common", ref);
      expect(await reply).toMatchObject({ result: { status: "not_found" } });
      expect(f.dev).not.toHaveBeenCalled();
    }
    f.deps.bindingOfSession.mockImplementation(f.deps.getBinding);
    expect(await f.broker.status(ref)).toMatchObject({ result: { status: "not_found" } });
  });

  it.each([
    "tool",
    "card",
  ] as const)("ends a redemption if the %s loses eligibility while waiting for the Mac", async (caller) => {
    const f = fixture();
    const t = turn("common");
    const ref = { deviceId, scopeId: "chat:1", requestId };
    await f.tool(t, "request_access");
    const started = deferred<void>();
    const reply = deferred<DeviceRunResult>();
    f.dev.mockImplementationOnce(() => {
      started.resolve();
      return reply.promise;
    });
    const result =
      caller === "tool" ? f.broker.execute(t, deviceId, "status", requestId) : f.broker.status(ref);
    await started.promise;
    if (caller === "tool") t.live = () => false;
    else f.readMembers.mockReturnValue(true);
    reply.resolve({ ok: true, result: { status: "authorized", requestId, grantToken } });
    expect(await result).toMatchObject(
      caller === "tool" ? { status: "not_found" } : { result: { status: "not_found" } },
    );
    f.readMembers.mockReturnValue(false);
    f.dev.mockClear();
    expect(await f.tool(turn("common"), "windows", { requestId })).toMatchObject({
      data: { status: "not_found" },
    });
    expect(f.dev).not.toHaveBeenCalled();
  });

  it("scopes a promoted fork, task, and topic separately", async () => {
    const f = fixture();
    let last: Turn | undefined;
    const scopes = [];
    for (const id of ["fork", "task", "topic"]) {
      const t = turn(id);
      if (last) {
        expect(await f.tool(t, "cancel", { requestId })).toMatchObject({
          data: { status: "not_found" },
        });
        expect(await f.tool(last, "cancel", { requestId })).toMatchObject({
          data: { stop: "stop_confirmed" },
        });
      }
      const opened = await f.tool(t, "request_access");
      if (opened.status !== "ok") throw new Error("expected a request");
      scopes.push((opened.data as { scopeId: string }).scopeId);
      last = t;
    }
    expect(scopes).toEqual(["chat:3", "chat:4", "chat:2"]);
  });

  it.each([
    ["legacy", "cancel", "unsupported_action"],
    ["legacy", "act", "unsupported_action"],
    ["replacement", "cancel", "connection_replaced"],
    ["replacement", "act", "connection_replaced"],
  ])("ends a request when the Mac reconnects as %s before %s", async (_host, operation, code) => {
    const f = fixture();
    const t = turn("common");
    await f.tool(t, "request_access");
    await f.tool(t, "status", { requestId });
    f.dev.mockClear();
    f.dev.mockResolvedValue({ ok: false, code, message: "ended" });
    const ref = { deviceId, scopeId: "chat:1", requestId };
    if (operation === "act")
      expect(await f.tool(t, "act", { requestId })).toMatchObject({
        data: { status: "not_found" },
      });
    expect(await f.broker.cancel("common", ref)).toMatchObject({ result: { status: "not_found" } });
    expect(await f.tool(t, "act", { requestId })).toMatchObject({ data: { status: "not_found" } });
    expect(f.dev.mock.calls.map((c) => c[1])).toEqual([`computer.scoped.${operation}`]);
  });

  it.each([
    "requestId",
    "deviceId",
    "scopeId",
  ])("rejects a malformed host %s without publishing any reply data", async (field) => {
    const f = fixture();
    f.dev.mockResolvedValueOnce({ ok: true, result: info }).mockResolvedValueOnce({
      ok: true,
      result: {
        requestId,
        requestToken,
        status: "pending_consent",
        [field]: requestToken,
      },
    });
    const result = await f.tool(turn("common"), "request_access");
    expect(result).toMatchObject({ data: { status: "invalid_response" } });
    expect(JSON.stringify(result)).not.toContain(requestToken);
    expect(await f.broker.status({ deviceId, scopeId: "chat:1", requestId })).toMatchObject({
      result: { status: "not_found" },
    });
    expect(f.dev).toHaveBeenCalledTimes(2);
  });

  it("ends a lost grant response without attempting window operations", async () => {
    const f = fixture();
    const t = turn("common");
    await f.tool(t, "request_access");
    f.dev.mockResolvedValueOnce({
      ok: true,
      result: { requestId, status: "authorized", revision: 2, expiresInMs: 60000 },
    });
    expect(await f.tool(t, "windows", { requestId })).toMatchObject({
      data: { status: "not_found", requestId },
    });
    expect(f.dev.mock.calls.map((call) => call[1])).toEqual([
      "system.info",
      "computer.scoped.request_access",
      "computer.scoped.status",
    ]);
  });

  it("delivers the authorized PNG to the model inline without a temporary file", async () => {
    const f = fixture();
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    const runBinary = rs.fn(async () => ({
      response: { type: "response" as const, ok: true as const, result: { binding: "bound" } },
      body: png,
    }));
    const devices = createNodeDevicesService(() => ({
      runBinary,
      run: rs.fn(),
      listDevices: rs.fn(),
      renameDevice: rs.fn(),
      removeDevice: rs.fn(),
      getDevicesStatus: rs.fn(),
      disconnect() {},
    }));
    const broker = new ComputerUseBroker({
      ...f.deps,
      devices: { runAction: f.dev, observeScreenshot: devices.observeScreenshot },
    });
    const t = turn("common");
    await broker.execute(t, deviceId, "request_access");
    const frames = async () =>
      (await readdir(tmpdir())).filter((name) => name.startsWith("rome-observe-")).sort();
    const before = await frames();
    try {
      const reply = await computerUseTurn.run(t, () =>
        callTool(useComputer, { computerUse: broker } as DeviceToolDeps, {
          deviceId,
          operation: "observe",
          requestId,
          arguments: { binding: "bound", screenshot: true },
        }),
      );
      expect(reply).toMatchObject({ status: "ok", data: { binding: "bound", [frame]: png } });
      expect(reply).not.toHaveProperty("data.path");
      expect(JSON.stringify(reply)).not.toContain(png.toString("base64"));
      expect(await frames()).toEqual(before);
      expect(runBinary).toHaveBeenCalledExactlyOnceWith(
        deviceId,
        "computer.scoped.observe",
        expect.objectContaining({
          binding: "bound",
          grantToken,
          scope: expect.objectContaining({ scopeId: "chat:1" }),
        }),
      );
    } finally {
      devices.close();
    }
  });

  it.each([
    { actions: ["computer.request_access"] },
    { computerUseScopeVersion: 1, capabilities: [{ id: "computer_use" }] },
  ])("requires a versioned host and a connection id before requesting access", async (host) => {
    const f = fixture();
    f.dev.mockResolvedValueOnce({ ok: true, result: host });
    expect(await f.tool(turn("common"), "request_access")).toMatchObject({
      data: { status: "upgrade_required" },
    });
    expect(f.dev.mock.calls.map((c) => c[1])).toEqual(["system.info"]);
  });

  it("resizes an oversized screenshot to fit inline model limits and omits an undecodable oversized frame", async () => {
    const f = fixture();
    const t = turn("common");
    await f.tool(t, "request_access");
    await f.tool(t, "status", { requestId });
    const bigPng = await sharp({
      create: { width: 2048, height: 1536, channels: 3, background: { r: 20, g: 40, b: 60 } },
    })
      .png()
      .toBuffer();
    f.observeScreenshot.mockResolvedValueOnce({
      ok: true,
      result: { binding: "bound", screenshot: { width: 2048, height: 1536, bytes: bigPng.length } },
      png: bigPng,
    });
    const resized = await f.tool(t, "observe", {
      requestId,
      arguments: { binding: "bound", screenshot: true },
    });
    expect(resized.status).toBe("ok");
    const delivered = (resized as { data: Record<PropertyKey, unknown> }).data[frame] as Uint8Array;
    expect(delivered).toBeInstanceOf(Uint8Array);
    const meta = await sharp(delivered).metadata();
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(1568);
    expect(delivered.byteLength).toBeLessThanOrEqual(3_750_000);
    expect(resized).toMatchObject({
      data: {
        screenshot: {
          width: meta.width,
          height: meta.height,
          bytes: delivered.byteLength,
        },
      },
    });

    const bogus = new Uint8Array(3_750_001);
    f.observeScreenshot.mockResolvedValueOnce({
      ok: true,
      result: { binding: "bound", screenshot: { width: 2048, height: 1536, bytes: bogus.length } },
      png: bogus,
    });
    const omitted = await f.tool(t, "observe", {
      requestId,
      arguments: { binding: "bound", screenshot: true },
    });
    expect(omitted).toMatchObject({
      status: "ok",
      data: {
        binding: "bound",
        screenshotOmitted: expect.stringContaining("omitted"),
      },
    });
    expect((omitted as { data: Record<PropertyKey, unknown> }).data[frame]).toBeUndefined();
  });

  it("forwards scrubbed host error guidance and details for window_occluded and action_outcome_unknown", async () => {
    const f = fixture();
    const t = turn("common");
    await f.tool(t, "request_access");
    await f.tool(t, "status", { requestId });
    f.dev.mockResolvedValueOnce({
      ok: false,
      code: "window_occluded",
      message: `Ask the user to dismiss the alert (${grantToken}).`,
      details: {
        occluder: { application: "universalAccessAuthWarn", title: "Accessibility" },
        grantToken,
      },
    });
    const occluded = await f.tool(t, "act", { requestId, arguments: { binding: "bound" } });
    expect(occluded).toMatchObject({
      status: "ok",
      data: {
        status: "window_occluded",
        message: "Ask the user to dismiss the alert ([redacted]).",
        reason: "Ask the user to dismiss the alert ([redacted]).",
        details: { occluder: { application: "universalAccessAuthWarn", title: "Accessibility" } },
      },
    });
    expect(JSON.stringify(occluded)).not.toContain(grantToken);

    f.dev.mockResolvedValueOnce({
      ok: false,
      code: "action_outcome_unknown",
      message: "Do not retry with a new action ID.",
    });
    const unknown = await f.tool(t, "act", { requestId, arguments: { binding: "bound" } });
    expect(unknown).toMatchObject({
      status: "ok",
      data: {
        status: "action_outcome_unknown",
        message: "Do not retry with a new action ID.",
        reason: "Do not retry with a new action ID.",
      },
    });
  });
});
