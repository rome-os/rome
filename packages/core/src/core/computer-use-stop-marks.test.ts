// Stop marks follow the guardian's messages through the input queue: a turn's
// Computer Use calls carry the mark of the newest message it has taken in.

import { context } from "@opentelemetry/api";
import type { InputStatusEvent } from "@rome-os/app-runtime";
import { describe, expect, it, rs } from "@rstest/core";
import { AgentInputQueue, type AgentTurnHandle } from "../agent/index.js";
import type { DeviceRunResult } from "../desktops/node-devices.js";
import { ComputerUseBroker } from "../connections/device/computer-use-broker.js";
import { StopMarks } from "../connections/device/computer-use-marks.js";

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

/** A Mac whose helper leases only to a call that carries its current stop mark. */
function mac() {
  const helper = { mark: first };
  const runAction = rs.fn(async (_device: string, action: string, args: unknown) => {
    if (action === "system.info")
      return { ok: true, result: { capabilities: [capability] } } as DeviceRunResult;
    const { lease } = args as { lease: { mark: string } };
    return (
      lease.mark === helper.mark
        ? { ok: true, result: { windows: [] } }
        : { ok: false, code: "stopped", message: "The person stopped Computer Use." }
    ) as DeviceRunResult;
  });
  return { helper, runAction };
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

function fakeHandle(id: string): AgentTurnHandle {
  return {
    id,
    hasEnded: false,
    events: () => ({ async *[Symbol.asyncIterator]() {} }),
    ended: () => new Promise(() => {}),
    async stop() {
      return "requested";
    },
    turnContext: context.active(),
  };
}

describe("Computer Use stop marks across turns", () => {
  it("carries the old mark for a message queued before Stop and the new one once a later message is steered in", async () => {
    const marks = new StopMarks();
    const devices = mac();
    marks.hold(deviceId, first);
    let started = 0;
    const steer = rs.fn().mockResolvedValue("accepted" as const);
    const queue = new AgentInputQueue(
      () => fakeHandle(`turn-${++started}`),
      () => ({ steerUserInput: steer }),
      rs.fn(),
    );
    // The guardian's messages are stamped as they arrive.
    const send = (id: string) => {
      marks.stamp(id);
      return queue.submit({ inputId: id, prompt: id }, {});
    };
    const running = send("m1");
    // Queued behind the running turn, which has not begun yet, so it is not steered.
    send("m2");

    // The person presses Stop, and the new mark reaches Core.
    devices.helper.mark = second;
    marks.hold(deviceId, second);
    queue.finish(running.turnId);
    const turnId = () => `turn-${started}`;
    const turn = turnOf(turnId, () => queue.newestInput(turnId()));
    const computer = broker(marks, devices);
    expect(turn.turnId()).toBe("turn-2");
    expect(turn.newestInput()).toBe("m2");
    expect(await computer.execute(turn, deviceId, "windows")).toMatchObject({ status: "stopped" });

    // A message after Stop, steered into the running turn, lifts it for the turn's calls.
    await queue.beforeSend("turn-2");
    queue.ready("turn-2");
    send("m3");
    // The provider accepted the steer, but the model has not read it, so Stop still holds.
    await rs.waitFor(() => expect(steer).toHaveBeenCalled());
    expect(turn.newestInput()).toBe("m2");
    expect(await computer.execute(turn, deviceId, "windows")).toMatchObject({ status: "stopped" });
    await queue.observe({ inputId: "m3", state: "consumed" } as InputStatusEvent, "turn-2");
    expect(turn.newestInput()).toBe("m3");
    expect(await computer.execute(turn, deviceId, "windows")).toMatchObject({ status: "active" });
    const leases = devices.runAction.mock.calls
      .filter(([, action]) => action === "computer.windows")
      .map(([, , args]) => (args as { lease: object }).lease);
    expect(leases).toEqual([
      { chat: "chat-1", turn: "turn-2", message: "m2", mark: first },
      { chat: "chat-1", turn: "turn-2", message: "m2", mark: first },
      { chat: "chat-1", turn: "turn-2", message: "m3", mark: second },
    ]);
  });
});
