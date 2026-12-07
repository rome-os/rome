import { describe, expect, it, rs } from "@rstest/core";
import type { DeviceRunResult } from "../../desktops/node-devices.js";
import { ComputerUseBroker } from "./computer-use-broker.js";
import { StopMarks, StopMarkWatcher } from "./computer-use-marks.js";

const deviceId = "da12e1ce-d154-4b8b-9810-e1df89a034a0";
const first = "c3RvcC1tYXJrLTAwMDAwMQ";
const second = "c3RvcC1tYXJrLTAwMDAwMg";
const capability = {
  id: "computer_use",
  prefix: "computer",
  title: "Window Control",
  personal: true,
  protocol: 2,
  state: "on",
  actions: [],
};
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A Mac whose helper leases only to a call that carries its current stop mark. */
function mac() {
  const helper = { mark: first, connected: true };
  const watches: Array<(response: DeviceRunResult) => void> = [];
  const runAction = rs.fn(async (_device: string, action: string, args: unknown) => {
    if (action === "system.info")
      return {
        ok: true,
        result: { capabilities: [{ ...capability, stopMark: helper.mark }] },
      } as DeviceRunResult;
    if (action === "computer.watch") {
      const { after } = args as { after?: string };
      if (after !== helper.mark)
        return { ok: true, result: { stopMark: helper.mark } } as DeviceRunResult;
      return new Promise<DeviceRunResult>((resolve) => watches.push(resolve));
    }
    const { lease } = args as { lease: { mark: string } };
    return (
      lease.mark === helper.mark
        ? { ok: true, result: { windows: [], stopMark: helper.mark } }
        : { ok: false, code: "stopped", message: "The person stopped Computer Use.", details: {} }
    ) as DeviceRunResult;
  });
  const getStatus = rs.fn(async () => ({
    connection: "online" as const,
    checkedAt: new Date().toISOString(),
    devices: [{ id: deviceId, name: "Mac", platform: "darwin", status: "connected" as const }],
  }));
  /** Ends the pending watch, as the host does when the mark changes or the helper goes away. */
  const answerWatch = (response: DeviceRunResult) => watches.splice(0).forEach((w) => w(response));
  return { helper, runAction, getStatus, answerWatch };
}

function broker(marks: StopMarks, devices: ReturnType<typeof mac>) {
  const chat = { id: "chat-1", chatId: 1, type: "webchat", name: null };
  return new ComputerUseBroker({
    inlinePng: () => ({}),
    chatOfSession: () => chat,
    exclusiveDashboard: () => true,
    ownsChat: () => true,
    canControl: (actor) => actor?.kind === "guardian",
    origin: () => undefined,
    marks,
    devices: {
      runAction: devices.runAction,
      observeScreenshot: rs.fn(),
    },
  });
}

function turnOf(turnId: () => string, newestInput: () => string | undefined) {
  return {
    sessionId: "chat-1",
    isSubagent: false,
    turnId,
    actor: () => ({ kind: "guardian" }),
    source: () => ({ kind: "user" as const }),
    live: () => true,
    newestInput,
    threadContext: () => ({ channel: "webchat", threadId: "chat-1" }),
  };
}

describe("Computer Use stop marks", () => {
  it("keeps a turn able to lease when a reconnect sends the same mark", async () => {
    const marks = new StopMarks();
    const devices = mac();
    const watcher = new StopMarkWatcher({ devices, marks, scanMs: 60_000, retryMs: 5 });
    watcher.start();
    await rs.waitFor(() => expect(marks.of(deviceId)).toBe(first));
    marks.stamp("message-1");
    const turn = turnOf(
      () => "turn-1",
      () => "message-1",
    );
    const computer = broker(marks, devices);
    expect(await computer.execute(turn, deviceId, "windows")).toMatchObject({ status: "active" });

    // The helper's connection drops and comes back with the mark it had.
    devices.answerWatch({ ok: false, code: "helper_unavailable", message: "gone" });
    await tick();
    await rs.waitFor(() =>
      expect(devices.runAction.mock.calls.filter(([, a]) => a === "computer.watch").length).toBe(2),
    );
    expect(marks.of(deviceId)).toBe(first);
    expect(await computer.execute(turn, deviceId, "windows")).toMatchObject({ status: "active" });
    watcher.stop();
  });

  it("learns the mark of a Mac whose helper was still starting within seconds, not at the next scan", async () => {
    const marks = new StopMarks();
    const devices = mac();
    // Onboarding: the Mac is connected, but its host has not reached the helper yet.
    let helperUp = false;
    const answer = devices.runAction.getMockImplementation()!;
    devices.runAction.mockImplementation(async (device, action, args) => {
      if (helperUp) return answer(device, action, args);
      if (action === "system.info")
        return { ok: true, result: { capabilities: [capability] } } as DeviceRunResult;
      return { ok: false, code: "helper_unavailable", message: "not running", details: {} };
    });
    const watcher = new StopMarkWatcher({ devices, marks, scanMs: 60_000, retryMs: 5 });
    watcher.start();
    await rs.waitFor(() =>
      expect(devices.runAction.mock.calls.some(([, a]) => a === "computer.watch")).toBe(true),
    );
    expect(marks.of(deviceId)).toBeUndefined();
    helperUp = true;
    await rs.waitFor(() => expect(marks.of(deviceId)).toBe(first));
    expect(devices.getStatus).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  it("stops asking a Mac that does not speak protocol 2 until the next scan", async () => {
    const marks = new StopMarks();
    const devices = mac();
    devices.runAction.mockImplementation(
      async () =>
        ({
          ok: true,
          result: { capabilities: [{ ...capability, protocol: 1 }] },
        }) as DeviceRunResult,
    );
    const watcher = new StopMarkWatcher({ devices, marks, scanMs: 60_000, retryMs: 5 });
    watcher.start();
    await rs.waitFor(() => expect(devices.runAction).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(devices.runAction).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  it("starts following a Mac the broker reached before the scan found it", async () => {
    const marks = new StopMarks();
    const devices = mac();
    devices.getStatus.mockResolvedValue({
      connection: "online",
      checkedAt: new Date().toISOString(),
      devices: [],
    });
    const watcher = new StopMarkWatcher({ devices, marks, scanMs: 60_000 });
    watcher.start();
    await tick();
    expect(marks.of(deviceId)).toBeUndefined();
    watcher.follow(deviceId);
    watcher.follow(deviceId);
    await rs.waitFor(() => expect(marks.of(deviceId)).toBe(first));
    expect(devices.runAction.mock.calls.filter(([, a]) => a === "system.info")).toHaveLength(1);
    watcher.stop();
  });

  it("changes nothing for a mark equal to the one held, and keeps a message's first stamp", () => {
    const marks = new StopMarks();
    marks.hold(deviceId, first);
    marks.stamp("m1");
    marks.hold(deviceId.toUpperCase(), first);
    marks.hold(deviceId, "not a mark");
    marks.hold(deviceId, second);
    marks.stamp("m1");
    expect(marks.stampOf("m1", deviceId)).toBe(first);
    expect(marks.of(deviceId)).toBe(second);
    expect(marks.stampOf("m2", deviceId)).toBe("");
  });
});
