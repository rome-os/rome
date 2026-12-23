// Routines saved under the older names of a device's tools, as a start of Rome
// carries them, on a Rome Node whose devices are the test's.

import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { deviceConnections } from "../db/schema/devices.js";
import type { Devices } from "../devices/devices.js";
import { createDevices } from "../devices/index.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { startRomeNode, type TestDevice, type TestRomeNode } from "../test/rome-node.js";
import { carrySavedDeviceCalls, deviceChoiceNotice } from "./saved-device-calls.js";

let node: TestRomeNode;
let testDb: TestDb;
let routines: RoutinesRepository;
let devices: Devices;
let asked: { id: string; tool: string; names: readonly string[] }[];

beforeEach(async () => {
  node = await startRomeNode();
  testDb = createTestDb();
  routines = new RoutinesRepository(testDb.db);
  devices = createDevices({
    db: testDb.db,
    turnOffSyncedData: () => {},
    createClient: node.createClient,
  });
  asked = [];
});
afterEach(async () => {
  await node.close();
  testDb.close();
});

const report = (device: TestDevice, on = true) =>
  Effect.runSync(
    devices.receiveReport({
      device: device.id,
      abilities: [
        {
          id: "sketchpad",
          title: "Sketchpad",
          on,
          tools: [{ name: "sketch.draw", description: "", readOnly: false, inputSchema: {} }],
        },
      ],
    }),
  );
const save = (actionName: string, args: Record<string, unknown>, name = "Morning sketch") =>
  routines.create({
    name,
    trigger: {
      type: "schedule",
      localTime: "09:00",
      tzid: "UTC",
      tzMode: "fixed",
      rrule: "FREQ=DAILY",
    },
    actionName,
    args,
  });
const carry = (over: Partial<Parameters<typeof carrySavedDeviceCalls>[0]> = {}) =>
  carrySavedDeviceCalls({
    routines,
    devices,
    startRomeNode: async () => {},
    ask: async ({ id }, tool, names) => void asked.push({ id, tool, names }),
    ...over,
  });
const saved = async (id: string) => {
  const { actionName, account, args } = (await routines.findById(id))!;
  return { actionName, account, args };
};
const DRAW = "device:sketch.draw";

it("keeps the device a saved call names, under both older names", async () => {
  report(node.signIn());
  const tool = await save("system:run_on_device", {
    operation: "sketch.draw",
    arguments: { length: 3 },
    deviceId: "phone-1",
  });
  const action = await save("core:device_run", {
    operation: "device:sketch.draw",
    args: { length: 4 },
    device: "phone-1",
  });
  const other = await save("system:read_devices", {});
  await carry();
  expect(await saved(tool)).toEqual({ actionName: DRAW, account: "phone-1", args: { length: 3 } });
  expect(await saved(action)).toEqual({
    actionName: DRAW,
    account: "phone-1",
    args: { length: 4 },
  });
  expect((await saved(other)).actionName).toBe("system:read_devices");
  expect(asked).toEqual([]);
});

it("gives a call without a device the only one that has the tool", async () => {
  const [phone, off, gone] = [node.signIn(), node.signIn(), node.signIn()];
  report(phone);
  report(off, false);
  report(gone);
  // Removed from the account elsewhere, so only Rome Cloud's list says so.
  node.devices.delete(gone.id);
  const id = await save("system:run_on_device", { operation: "sketch.draw" });
  await carry();
  expect(await saved(id)).toEqual({ actionName: DRAW, account: phone.id, args: {} });
  expect(asked).toEqual([]);
});

it("asks which of several devices, once, and never picks one later", async () => {
  const [one, two] = [node.signIn({ name: "Phone" }), node.signIn({ name: "Tablet" })];
  report(one);
  report(two);
  const id = await save("core:device_run", { operation: "sketch.draw" });
  const paused = await save("core:device_run", { operation: "sketch.draw" });
  await routines.update(paused, { enabled: false });
  await carry();
  expect(asked).toEqual([
    { id, tool: "sketch.draw", names: expect.arrayContaining(["Phone", "Tablet"]) },
  ]);
  node.devices.delete(two.id);
  await carry();
  expect(asked).toHaveLength(1);
  for (const each of [id, paused])
    expect(await saved(each)).toEqual({ actionName: DRAW, account: null, args: {} });
});

const silence = (device: TestDevice) =>
  testDb.db
    .update(deviceConnections)
    .set({ lastSeenAt: Date.now() - 8 * 24 * 60 * 60 * 1000 })
    .where(eq(deviceConnections.deviceId, device.id));

it("asks before it uses a device that has long been silent", async () => {
  const phone = node.signIn({ name: "Old phone" });
  report(phone);
  await silence(phone);
  const id = await save("core:device_run", { operation: "sketch.draw" });
  await carry();
  expect(asked).toEqual([{ id, tool: "sketch.draw", names: ["Old phone"] }]);
  expect((await saved(id)).account).toBeNull();
});

it("gives a call the phone in use, beside a replaced one that never signed out", async () => {
  const [old, phone] = [node.signIn({ name: "Old phone" }), node.signIn({ name: "New phone" })];
  report(old);
  await silence(old);
  report(phone);
  const id = await save("system:run_on_device", { operation: "sketch.draw" });
  await carry();
  expect((await saved(id)).account).toBe(phone.id);
  expect(asked).toEqual([]);
});

it("asks when no device has the tool on, and carries the call though asking failed", async () => {
  const id = await save("system:run_on_device", { operation: "sketch.draw" });
  await carry({
    ask: async (_routine, _tool, names) => {
      asked.push({ id, tool: "", names });
      throw new Error("no chat");
    },
  });
  expect(asked).toEqual([{ id, tool: "", names: [] }]);
  expect(await saved(id)).toEqual({ actionName: DRAW, account: null, args: {} });
});

it("goes by the last reports while Rome Cloud is out of reach", async () => {
  const phone = node.signIn();
  report(phone);
  node.cloud = "down";
  const id = await save("system:run_on_device", { operation: "sketch.draw" });
  await carry();
  expect((await saved(id)).account).toBe(phone.id);
});

it("decides nothing without a list of devices, and carries only calls that name one", async () => {
  const phone = node.signIn();
  report(phone);
  const named = await save("core:device_run", { operation: "sketch.draw", device: "phone-1" });
  const id = await save("core:device_run", { operation: "sketch.draw" });
  await carry({ startRomeNode: () => Promise.reject(new Error("no Rome Node")) });
  expect((await saved(named)).account).toBe("phone-1");
  expect((await saved(id)).actionName).toBe("core:device_run");
  expect(asked).toEqual([]);
  await carry();
  expect((await saved(id)).account).toBe(phone.id);
});

it("starts Rome Node only for a call that names no device", async () => {
  let started = 0;
  const startRomeNode = async () => void started++;
  await save("system:run_on_device", { operation: "sketch.draw", deviceId: "phone-1" });
  await carry({ startRomeNode });
  expect(started).toBe(0);
  await save("system:run_on_device", { operation: "sketch.draw" });
  await carry({ startRomeNode });
  await carry({ startRomeNode });
  expect(started).toBe(1);
});

it("leaves a call that names no tool as it is", async () => {
  const id = await save("core:device_run", { device: "phone-1" });
  await carry();
  expect((await saved(id)).actionName).toBe("core:device_run");
});

it("names the routine, the tool and the devices in both languages", () => {
  for (const language of ["zh-CN", null]) {
    const notice = deviceChoiceNotice("Sketch", "sketch.draw", ["Phone", "Tablet"], language);
    for (const word of ["Sketch", "sketch.draw", "Phone", "Tablet"]) expect(notice).toContain(word);
  }
});
