import { readFileSync } from "node:fs";
import { describe, it, expect, rs } from "@rstest/core";
import { speaksProtocol } from "@rome-os/node-core";
import sharp from "sharp";
import { ComputerUseBroker, computerUseTurn } from "./computer-use-broker.js";
import { StopMarks } from "./computer-use-marks.js";
import { useComputer, type DeviceToolDeps } from "./agent-tools.js";
import { callTool } from "../../apps/actions/agent-tool-contract.js";
import type { DeviceRunResult } from "../../desktops/node-devices.js";

// The examples the host's tests read too, so a field one side drops fails both.
const contract = JSON.parse(
  readFileSync(
    new URL("../../../../rome-node-core/src/computer-use/fixtures/core-host.json", import.meta.url),
    "utf8",
  ),
) as {
  capability: Record<string, unknown>;
  calls: Array<{ action: string; args: Record<string, unknown>; result: Record<string, unknown> }>;
  refusals: Array<{ action: string; response: Extract<DeviceRunResult, { ok: false }> }>;
};

const frame = Symbol("testFrame");
const deviceId = "da12e1ce-d154-4b8b-9810-e1df89a034a0";
const mark = contract.capability.stopMark as string;
const laterMark = "c3RvcC1tYXJrLTAwMDAwMg";
const origin = "https://ray.romeos.cc";

type Turn = NonNullable<Parameters<ComputerUseBroker["execute"]>[0]>;
function turn(chat: string, message = "message-1"): Turn {
  return {
    sessionId: chat,
    turnId: () => "turn-1",
    actor: () => ({ kind: "guardian" }),
    live: () => true,
    source: () => ({ kind: "user" }),
    newestInput: () => message,
    isSubagent: false,
    threadContext: () => ({ channel: "webchat", threadId: chat }),
  };
}

function fixture(capability: unknown = contract.capability) {
  const chats = ["chat-1", "visitor", "telegram", "unpromoted"].map((id, i) => ({
    id,
    name: null,
    type: id === "unpromoted" ? "fork" : id === "telegram" ? "channel" : "webchat",
    chatId: id === "unpromoted" ? null : i + 1,
    ownerKey: id === "visitor" ? "visitor:member" : null,
  }));
  const readMembers = rs.fn(() => false);
  const runAction = rs.fn(
    async (_device: string, action: string, _args: unknown): Promise<DeviceRunResult> =>
      action === "system.info"
        ? { ok: true, result: { capabilities: [{ id: "shell" }, capability] } }
        : { ok: true, result: { windows: [], stopMark: mark } },
  );
  const observeScreenshot = rs.fn(
    async (_device: string, _args: unknown): Promise<DeviceRunResult> => ({
      ok: true,
      result: { binding: "bound" },
    }),
  );
  const marks = new StopMarks();
  // The default message reached Core after Core heard from the Mac.
  marks.hold(deviceId, mark);
  marks.stamp("message-1");
  const deps = {
    inlinePng: (bytes: Uint8Array) => ({ [frame]: bytes }),
    devices: { runAction, observeScreenshot },
    chatOfSession: (id: string) => chats.find((chat) => chat.id === id) ?? null,
    exclusiveDashboard: () => !readMembers(),
    ownsChat: (chat: { ownerKey?: string | null }) => !chat.ownerKey,
    canControl: (actor: { kind: string } | undefined) => actor?.kind === "guardian",
    origin: () => origin,
    marks,
  };
  const broker = new ComputerUseBroker(deps);
  const tool = (t: Turn, operation: string, args?: Record<string, unknown>) =>
    computerUseTurn.run(t, () =>
      callTool(useComputer, { computerUse: broker } as DeviceToolDeps, {
        deviceId,
        operation,
        ...(args ? { arguments: args } : {}),
      }),
    );
  const sent = () =>
    runAction.mock.calls
      .filter(([, action]) => action !== "system.info")
      .map(([, action, args]) => ({ action, args: args as Record<string, unknown> }));
  return { broker, deps, marks, runAction, observeScreenshot, readMembers, tool, sent };
}

describe("Computer Use through Core", () => {
  it.each(
    contract.calls.filter((call) => call.action !== "computer.watch"),
  )("sends $action as the host expects and returns its result as active", async (call) => {
    const f = fixture();
    f.marks.hold(deviceId, mark);
    f.marks.stamp("message-1");
    f.runAction.mockImplementation(async (_device, action) =>
      action === "system.info"
        ? { ok: true, result: { capabilities: [contract.capability] } }
        : { ok: true, result: call.result },
    );
    const { protocol: _protocol, lease: _lease, ...args } = call.args;
    const operation = call.action.replace("computer.", "");
    const reply = await f.tool(
      turn("chat-1"),
      operation,
      Object.keys(args).length ? args : undefined,
    );
    const [request] = f.sent();
    expect(request.action).toBe(call.action);
    expect(speaksProtocol(request.action, request.args)).toBe(true);
    expect(Object.keys(request.args).sort()).toEqual(Object.keys(call.args).sort());
    expect(request.args.lease).toEqual({
      chat: "chat-1",
      turn: "turn-1",
      message: "message-1",
      mark,
      origin,
    });
    const { stopMark: _mark, ...result } = call.result;
    expect(reply).toEqual({ status: "ok", data: { ...result, status: "active" } });
  });

  it.each(
    contract.refusals,
  )("returns the host's $response.code with its reason and details", async ({
    action,
    response,
  }) => {
    const f = fixture();
    f.runAction.mockImplementation(async (_device, name) =>
      name === "system.info"
        ? { ok: true, result: { capabilities: [contract.capability] } }
        : response,
    );
    const { stopMark: _mark, ...details } = response.details ?? {};
    expect(await f.tool(turn("chat-1"), action.replace("computer.", ""), { binding: "b" })).toEqual(
      {
        status: "ok",
        data: { ...details, status: response.code, reason: response.message },
      },
    );
    expect(f.marks.of(deviceId)).toBe(mark);
  });

  it("answers switch_off for a Mac whose device switch is off, from its info or its refusal", async () => {
    const f = fixture();
    const limited: DeviceRunResult = {
      ok: false,
      code: "computer_use_off",
      message: "Computer use is turned off.",
    };
    f.runAction.mockImplementation(async (_device, name) =>
      name === "system.info" ? { ok: true, result: { actions: [], computerUse: false } } : limited,
    );
    const off = {
      status: "switch_off",
      reason: expect.stringContaining('turn on "Computer use" for this Mac'),
    };
    expect(await f.tool(turn("chat-1"), "windows")).toEqual({ status: "ok", data: off });
    expect(f.sent()).toEqual([]);
    // The switch turned off between system.info and the call.
    f.runAction.mockImplementation(async (_device, name) =>
      name === "system.info"
        ? { ok: true, result: { capabilities: [contract.capability] } }
        : limited,
    );
    expect(await f.tool(turn("chat-1"), "windows")).toEqual({ status: "ok", data: off });
  });

  it.each([
    [
      "a host on the old protocol",
      { id: "computer_use", prefix: "computer", actions: [] },
      "older",
    ],
    ["a protocol 1 host", { ...contract.capability, protocol: 1 }, "older"],
    ["a newer host", { ...contract.capability, protocol: 3 }, "newer"],
  ])("answers upgrade_required to %s without forwarding", async (_case, capability, says) => {
    const f = fixture(capability);
    expect(await f.tool(turn("chat-1"), "windows")).toMatchObject({
      data: { status: "upgrade_required", reason: expect.stringContaining(says) },
    });
    expect(f.sent()).toEqual([]);
  });

  it.each([
    "a member's chat",
    "a channel chat",
    "an unpromoted chat",
    "a shared dashboard",
    "a member's turn",
    "a mixed turn",
    "a routine",
    "a subagent",
    "an ended turn",
    "another thread",
  ])("refuses a call from %s before contacting the Mac", async (scenario) => {
    const f = fixture();
    const chat =
      {
        "a member's chat": "visitor",
        "a channel chat": "telegram",
        "an unpromoted chat": "unpromoted",
      }[scenario] ?? "chat-1";
    const t = turn(chat);
    if (scenario === "a shared dashboard") f.readMembers.mockReturnValue(true);
    if (scenario === "a member's turn") t.actor = () => ({ kind: "visitor" });
    if (scenario === "a mixed turn") t.actor = () => undefined;
    if (scenario === "a routine") t.source = () => ({ kind: "system" });
    if (scenario === "a subagent") Object.assign(t, { isSubagent: true });
    if (scenario === "an ended turn") t.live = () => false;
    if (scenario === "another thread")
      t.threadContext = () => ({ channel: "webchat", threadId: "x" });
    expect(await f.tool(t, "windows")).toMatchObject({ data: { status: "forbidden" } });
    expect(f.runAction).not.toHaveBeenCalled();
  });

  it("refuses a lease or protocol the agent tries to supply", async () => {
    const f = fixture();
    for (const args of [{ lease: { chat: "other" } }, { protocol: 2 }]) {
      expect(await f.tool(turn("chat-1"), "windows", args)).toMatchObject({
        data: { status: "invalid_request" },
      });
    }
    expect(f.runAction).not.toHaveBeenCalled();
  });

  it("refuses a turn that ended while the host answered, and keeps the mark the host reported", async () => {
    const f = fixture();
    const t = turn("chat-1");
    let live = true;
    t.live = () => live;
    f.runAction.mockImplementation(async (_device, action) => {
      if (action === "system.info")
        return { ok: true, result: { capabilities: [contract.capability] } };
      live = false;
      return { ok: true, result: { windows: [], stopMark: laterMark } };
    });
    expect(await f.tool(t, "windows")).toMatchObject({ data: { status: "forbidden" } });
    expect(f.marks.of(deviceId)).toBe(laterMark);
  });

  it("sends the mark of the turn's newest guardian message, never the latest one", async () => {
    const f = fixture();
    f.marks.hold(deviceId, mark);
    f.marks.stamp("before-stop");
    f.marks.hold(deviceId, laterMark);
    f.marks.stamp("after-stop");
    await f.tool(turn("chat-1", "before-stop"), "windows");
    await f.tool(turn("chat-1", "after-stop"), "windows");
    expect(f.sent().map(({ args }) => (args.lease as { mark: string }).mark)).toEqual([
      mark,
      laterMark,
    ]);
  });

  it("names why a message that reached Core before the Mac's mark is refused, and starts following the Mac", async () => {
    const f = fixture();
    const follow = rs.fn();
    const marks = new StopMarks();
    const broker = new ComputerUseBroker({ ...f.deps, marks, follow });
    // The message arrived before Core heard from the Mac, so it carries no mark for it.
    marks.stamp("first-message");
    f.runAction.mockImplementation(async (_device, action, args) => {
      if (action === "system.info")
        return { ok: true, result: { capabilities: [{ id: "shell" }, contract.capability] } };
      return (args as { lease: { mark: string } }).lease.mark
        ? { ok: true, result: { windows: [], stopMark: mark } }
        : { ok: false, code: "restarted", message: "Computer Use restarted on this Mac." };
    });
    const reply = await broker.execute(turn("chat-1", "first-message"), deviceId, "windows");
    expect(reply).toMatchObject({
      status: "restarted",
      reason:
        "This message reached Rome before Rome heard from this Mac. Ask the guardian to send a new message.",
    });
    // The helper still sees the call, so its earlier refusals keep their place in the order.
    expect(f.sent().map(({ args }) => (args.lease as { mark: string }).mark)).toEqual([""]);
    expect(follow).toHaveBeenCalledWith(deviceId);
    f.runAction.mockClear();
    // The info call gave Core the Mac's mark, so the guardian's next message reaches the helper.
    marks.stamp("next-message");
    expect(await broker.execute(turn("chat-1", "next-message"), deviceId, "windows")).toMatchObject(
      { status: "active" },
    );
    expect(f.sent().map(({ args }) => (args.lease as { mark: string }).mark)).toEqual([mark]);
  });

  it("reports the helper's earlier refusal for an unstamped message", async () => {
    const f = fixture();
    const marks = new StopMarks();
    const broker = new ComputerUseBroker({ ...f.deps, marks });
    marks.stamp("first-message");
    f.runAction.mockImplementation(async (_device, action) =>
      action === "system.info"
        ? { ok: true, result: { capabilities: [{ id: "shell" }, contract.capability] } }
        : { ok: false, code: "not_admitted", message: "This program may not use Computer Use." },
    );
    expect(
      await broker.execute(turn("chat-1", "first-message"), deviceId, "windows"),
    ).toMatchObject({
      status: "not_admitted",
    });
  });

  it("still reports a switched-off Mac before an unstamped message", async () => {
    const f = fixture();
    f.runAction.mockResolvedValue({ ok: true, result: { computerUse: false, capabilities: [] } });
    expect(await f.broker.execute(turn("chat-1", "unknown"), deviceId, "windows")).toMatchObject({
      status: "switch_off",
    });
  });

  it("delivers a screenshot inline and fits an oversized one to the model's limits", async () => {
    const f = fixture();
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    f.observeScreenshot.mockResolvedValueOnce({
      ok: true,
      result: { binding: "bound", stopMark: mark },
      png,
    });
    const reply = await f.tool(turn("chat-1"), "observe", { binding: "bound", screenshot: true });
    expect(reply).toMatchObject({
      status: "ok",
      data: { binding: "bound", status: "active", [frame]: png },
    });
    expect(f.observeScreenshot).toHaveBeenCalledExactlyOnceWith(
      deviceId,
      expect.objectContaining({ protocol: 2, binding: "bound", screenshot: true }),
    );

    const big = await sharp({
      create: { width: 2048, height: 1536, channels: 3, background: { r: 20, g: 40, b: 60 } },
    })
      .png()
      .toBuffer();
    f.observeScreenshot.mockResolvedValueOnce({
      ok: true,
      result: { binding: "bound", screenshot: { width: 2048, height: 1536, bytes: big.length } },
      png: big,
    });
    const resized = (await f.tool(turn("chat-1"), "observe", {
      binding: "bound",
      screenshot: true,
    })) as { data: Record<PropertyKey, unknown> };
    const delivered = resized.data[frame] as Uint8Array;
    const meta = await sharp(delivered).metadata();
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(1568);
    expect(resized.data.screenshot).toEqual({
      width: meta.width,
      height: meta.height,
      bytes: delivered.byteLength,
    });

    f.observeScreenshot.mockResolvedValueOnce({
      ok: true,
      result: { binding: "bound" },
      png: new Uint8Array(3_750_001),
    });
    const omitted = (await f.tool(turn("chat-1"), "observe", {
      binding: "bound",
      screenshot: true,
    })) as { data: Record<PropertyKey, unknown> };
    expect(omitted.data.screenshotOmitted).toEqual(expect.stringContaining("omitted"));
    expect(omitted.data[frame]).toBeUndefined();
  });
});
