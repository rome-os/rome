import { expect, it, rs } from "@rstest/core";
import { endComputerSessionsForChat, type DeviceRunResult } from "./node-devices.js";

it("sends the stopped chat once to each listed Mac, including offline Macs", async () => {
  const devices = [
    { id: "online", platform: "macos" },
    { id: "offline", platform: "macos" },
    { id: "older-mac", platform: "macos" },
    { id: "online", platform: "macos" },
    { id: "linux", platform: "linux" },
    { id: "unknown", platform: null },
  ].map((record) => ({ ...record, name: record.id }));
  const runAction = rs.fn(async (id: string): Promise<DeviceRunResult> => {
    if (id === "offline") throw new Error("offline");
    if (id === "older-mac") return { ok: false, code: "unsupported_action", message: "old host" };
    return { ok: true, result: { ended: 2 } };
  });
  await endComputerSessionsForChat(
    { listDevices: async () => ({ devices }), runAction },
    "member-chat",
  );
  expect(runAction.mock.calls).toEqual(
    ["online", "offline", "older-mac"].map((id) => [
      id,
      "computer.end_chat",
      { chat: "member-chat" },
    ]),
  );
});

it("never sends cleanup after an empty or failed device listing", async () => {
  const runAction = rs.fn();
  for (const listDevices of [
    async () => ({ devices: [] }),
    async () => null,
    async () => {
      throw new Error("offline");
    },
  ]) {
    await endComputerSessionsForChat({ listDevices, runAction }, "chat");
  }
  expect(runAction).not.toHaveBeenCalled();
});
