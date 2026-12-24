// The device tools and their older names as agents call them, on a Rome Node
// whose devices are the test's.

import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { Effect } from "effect";
import type { SessionActor } from "../access/session-actor.js";
import { worksForTeam } from "../access/team.js";
import { withAskingDevice } from "../apps/actions/asking-device.js";
import type { ThreadContext } from "../core/types.js";
import type { Devices } from "../devices/devices.js";
import { createDevices } from "../devices/index.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { createTestRome, type TestRome } from "../test/kit/index.js";
import { startRomeNode, type TestDevice, type TestRomeNode } from "../test/rome-node.js";
import { DeviceActions } from "./device-actions.js";
import {
  type DeviceToolDeps,
  deviceTools,
  readDevices,
  registerOlderDeviceActions,
} from "./device-agent-tools.js";

let node: TestRomeNode;
let testDb: TestDb;
let rome: TestRome;
let devices: Devices;
let deps: DeviceToolDeps;

beforeEach(async () => {
  node = await startRomeNode();
  testDb = createTestDb();
  rome = await createTestRome();
  devices = createDevices({
    db: testDb.db,
    turnOffSyncedData: () => {},
    createClient: node.createClient,
  });
  const forTeam: DeviceToolDeps["forTeam"] = ({ actor }) =>
    worksForTeam(actor, { isCloudEmailAllowed: (email) => email === MEMBER.email });
  deps = {
    devices,
    romeNode: { state: async () => "online" },
    actions: new DeviceActions(devices, forTeam, () => "Pad"),
    forTeam,
  };
  for (const tool of deviceTools) rome.actionRegistry.register(tool.action(deps));
  registerOlderDeviceActions(rome.actionRegistry, deps);
});
afterEach(async () => {
  await rome.cleanup();
  await node.close();
  testDb.close();
});

const inputSchema = { type: "object", properties: { length: { type: "number" } } };
const report = (device: TestDevice, on = true) =>
  Effect.runSync(
    devices.receiveReport({
      device: device.id,
      abilities: [
        {
          id: "sketchpad",
          title: "Sketchpad",
          on,
          tools: [{ name: "sketch.draw", description: "Draws.", readOnly: false, inputSchema }],
        },
      ],
    }),
  );

const GUARDIAN = { kind: "guardian" } as SessionActor;
const MEMBER = { kind: "visitor", accountId: "m", email: "member@x.test" } as const;
/** Someone an app is shared with, who is not on the team. */
const VISITOR = { kind: "visitor", accountId: "v", email: "v@x.test" } as const;
const chat = { channel: "webchat", threadId: "chat-1" } as ThreadContext;
const call = (name: string, args: Record<string, unknown> = {}, over: object = {}) =>
  rome.actionEngine.run(name, args, {
    initiator: "agent:main",
    actor: GUARDIAN,
    channelContext: chat,
    ...over,
  });
const errorOf = async (answer: ReturnType<typeof call>) => {
  const result = await answer;
  if (result.status !== "error") throw new Error(JSON.stringify(result));
  return result.error;
};

describe.each(["system:read_devices", "core:device_describe"])("%s", (name) => {
  it("lists each device, whether it is online, and the actions of what it has on", async () => {
    const phone = node.signIn({ name: "Phone" });
    const pad = node.signIn({ name: "Pad", online: false });
    const mac = node.signIn({ name: "Mac", platform: "darwin" });
    report(phone);
    report(pad, false);
    const channelContext = withAskingDevice(chat, phone.id);

    const answer = await call(name, {}, { channelContext });

    expect(answer).toEqual({
      status: "ok",
      data: {
        deviceService: "online",
        askingDevice: { id: phone.id, connected: true },
        devices: [
          {
            deviceId: phone.id,
            name: "Phone",
            platform: "ios",
            status: "connected",
            lastSeenAt: expect.any(String),
            asking: true,
            capabilities: [
              {
                kind: "sketchpad",
                title: "Sketchpad",
                state: "working",
                personal: "unknown",
                operations: [
                  {
                    action: "device:sketch.draw",
                    access: "write",
                    description: "Draws.",
                    input: inputSchema,
                  },
                ],
              },
            ],
          },
          expect.objectContaining({
            deviceId: pad.id,
            status: "not_connected",
            capabilities: [
              expect.objectContaining({
                state: "off",
                next: expect.stringContaining("connect_service"),
                operations: [],
              }),
            ],
          }),
          expect.objectContaining({ deviceId: mac.id, platform: "darwin", capabilities: [] }),
        ],
      },
    });
    expect(phone.received).toEqual([]);
  });

  it("answers a member, and no one outside the team", async () => {
    expect(await call(name, {}, { actor: MEMBER })).toMatchObject({ status: "ok" });
    expect(await errorOf(call(name, {}, { actor: VISITOR }))).toMatch(/^team_only:/);
  });
});

it("says what to look at when Rome cannot tell which devices there are or are online", async () => {
  expect(await call("system:read_devices")).toMatchObject({
    data: { devices: [], note: expect.stringContaining("Settings › Devices") },
  });
  report(node.signIn());
  const running = deps.devices.list;
  deps.devices.list = () =>
    Effect.map(running(), (all) => all.map(({ online: _online, ...device }) => device));
  expect(await call("system:read_devices")).toMatchObject({
    data: { note: expect.stringContaining("Settings › Devices") },
  });
});

it.each([
  ["not_configured", "not linked to Rome Cloud"],
  ["not_running", "Settings › Devices can start it"],
  ["incompatible", "has to be restarted"],
] as const)("says when Rome's device service is %s, beside the last known devices", async (state, words) => {
  const phone = node.signIn();
  report(phone);
  deps.romeNode.state = async () => state;
  expect(await call("system:read_devices")).toMatchObject({
    data: {
      deviceService: state,
      note: expect.stringContaining(words),
      devices: [{ deviceId: phone.id }],
    },
  });
});

describe.each([
  ["system:run_on_device", "arguments", "deviceId"],
  ["core:device_run", "args", "device"],
])("%s", (name, args, device) => {
  it("runs on the device named and on no other", async () => {
    const [phone, pad] = [node.signIn(), node.signIn()];
    report(phone);
    report(pad);
    pad.answer = () => ({ drawn: true });

    for (const operation of ["sketch.draw", "device:sketch.draw"])
      expect(await call(name, { operation, [args]: { length: 3 }, [device]: pad.id })).toEqual({
        status: "ok",
        data: { device: { id: pad.id, name: "Pad" }, result: { drawn: true } },
      });
    pad.online = false;
    expect(await errorOf(call(name, { operation: "sketch.draw", [device]: pad.id }))).toMatch(
      /^offline: /,
    );

    expect(pad.received).toHaveLength(2);
    expect(phone.received).toEqual([]);
  });

  it("without a device runs on none, the one asked from included, and says what to call", async () => {
    const phone = node.signIn({ name: "Phone" });
    report(phone);
    const channelContext = withAskingDevice(chat, phone.id);

    const error = await errorOf(call(name, { operation: "sketch.draw" }, { channelContext }));

    expect(error).toContain(
      `Call device:sketch.draw instead, or name the device here as ${device}.`,
    );
    expect(error).toContain(`Phone (${phone.id})`);
    expect(phone.received).toEqual([]);
  });

  it("runs for a member, and for no one outside the team", async () => {
    const phone = node.signIn();
    report(phone);
    const saved = { operation: "sketch.draw", [device]: phone.id };
    expect(await errorOf(call(name, saved, { actor: VISITOR }))).toMatch(/^team_only:/);
    expect(phone.received).toEqual([]);
    expect(await call(name, saved, { actor: MEMBER })).toMatchObject({ status: "ok" });
    expect(phone.received).toHaveLength(1);
  });
});

describe("renaming and removing", () => {
  const rename = (deviceId: string, name: string, over = {}) =>
    call("system:rename_device", { deviceId, name }, over);

  it("renames a device, and says why not", async () => {
    const phone = node.signIn({ name: "Phone" });
    expect(await rename(phone.id, "Work phone")).toMatchObject({ data: { renamed: true } });
    expect(node.devices.get(phone.id)!.name).toBe("Work phone");
    expect(await errorOf(rename("gone", "Work phone"))).toContain("system:read_devices");
    expect(await errorOf(rename(phone.id, "x".repeat(81)))).toContain("1 to 80 characters");
    node.cloud = "lose answers";
    expect(await errorOf(rename(phone.id, "Phone"))).toMatch(/^outcome_unknown:/);
  });

  it("asks the guardian by the device's name, and removes it once approved", async () => {
    const phone = node.signIn({ name: "Phone" });
    const asked = await call("system:remove_device", { deviceId: phone.id });
    if (asked.status !== "pending_approval") throw new Error(JSON.stringify(asked));
    expect(node.devices.has(phone.id)).toBe(true);
    const { approvals } = rome.repos;
    const [approval] = await approvals.findPending();
    expect(JSON.stringify(approval)).toContain("Remove Phone");

    await approvals.resolvePending(approval!.id, "approve", "guardian");
    await rome.approvalHandler.onApproved(approval!.id);
    await expect.poll(() => node.devices.has(phone.id)).toBe(false);
  });

  it("lets a member do both, the removal once approved", async () => {
    const phone = node.signIn({ name: "Phone" });
    const over = { actor: MEMBER };
    expect(await rename(phone.id, "Ours", over)).toMatchObject({ data: { renamed: true } });
    expect(await call("system:remove_device", { deviceId: phone.id }, over)).toMatchObject({
      status: "pending_approval",
    });
    const [approval] = await rome.repos.approvals.findPending();
    await rome.repos.approvals.resolvePending(approval!.id, "approve", "visitor:m");
    await rome.approvalHandler.onApproved(approval!.id);
    await expect.poll(() => node.devices.has(phone.id)).toBe(false);
  });

  it("is refused to anyone outside the team, with no approval asked", async () => {
    const phone = node.signIn({ name: "Phone" });
    const over = { actor: VISITOR };
    expect(await errorOf(rename(phone.id, "Mine", over))).toMatch(/^team_only:/);
    expect(await errorOf(call("system:remove_device", { deviceId: phone.id }, over))).toMatch(
      /^team_only:/,
    );
    expect(node.devices.get(phone.id)!.name).toBe("Phone");
  });
});
