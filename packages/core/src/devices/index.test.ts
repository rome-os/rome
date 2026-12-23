// The promises of Devices (devices.ts), against a real Rome Node whose Rome
// Cloud, gateway and devices are the test's.

import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { Effect, Result } from "effect";
import { createTestDb, type TestDb } from "../test/db.js";
import {
  CUT_LINE,
  DeviceError,
  startRomeNode,
  type TestDevice,
  type TestRomeNode,
} from "../test/rome-node.js";
import type { DeviceReport, Devices } from "./devices.js";
import { createDevices } from "./index.js";
import { DeviceConnectionsRepository } from "./repository.js";

let node: TestRomeNode;
let testDb: TestDb;
let devices: Devices;
let turnedOff: string[];

/** Also what a restart of Rome does. */
const start = () => {
  devices = createDevices({
    db: testDb.db,
    turnOffSyncedData: (installId) => turnedOff.push(installId),
    createClient: node.createClient,
  });
};
beforeEach(async () => {
  node = await startRomeNode();
  testDb = createTestDb();
  turnedOff = [];
  start();
});
afterEach(async () => {
  await node.close();
  testDb.close();
});

type Reported = DeviceReport["abilities"][number];

const sketchpad: Reported = {
  id: "sketchpad",
  title: "Sketchpad",
  on: true,
  tools: [
    {
      name: "sketch.draw",
      description: "Draws a line.",
      readOnly: false,
      inputSchema: {
        type: "object",
        properties: { length: { type: "number" } },
        required: ["length"],
        additionalProperties: false,
      },
    },
  ],
};

const report = (device: TestDevice, abilities = [sketchpad], installId?: string) =>
  Effect.runSync(
    devices.receiveReport({ device: device.id, abilities, ...(installId ? { installId } : {}) }),
  );
const list = () => Effect.runPromise(devices.list());
const tools = () => Effect.runSync(devices.tools());
/** How something ended: "done", or why not. */
const endOf = async (effect: Effect.Effect<void, { _tag: string; reason?: string }>) => {
  const result = await Effect.runPromise(Effect.result(effect));
  if (Result.isSuccess(result)) return "done";
  return result.failure.reason ?? result.failure._tag;
};
const call = async (device: string, args: Record<string, unknown> = { length: 3 }, tool?: string) =>
  Effect.runPromise(
    Effect.result(devices.callTool({ device, tool: tool ?? "sketch.draw", args })),
  ).then((result) => (Result.isSuccess(result) ? result.success : result.failure));

describe("a device of any kind", () => {
  it("lists and runs the ability of a made-up tablet", async () => {
    const tablet = node.signIn({ name: "Slate", platform: "slate-os" });
    tablet.answer = (_tool, args) => ({ drawn: args });
    report(tablet, [
      { ...sketchpad, summary: "Rome draws.", labels: { fr: { title: "Carnet" } }, icon: "pen" },
    ]);

    expect(await list()).toEqual([
      {
        id: tablet.id,
        name: "Slate",
        platform: "slate-os",
        online: true,
        lastReportAt: expect.any(String),
        abilities: [
          {
            id: "sketchpad",
            title: "Sketchpad",
            summary: "Rome draws.",
            labels: { fr: { title: "Carnet" } },
            icon: "pen",
            on: true,
          },
        ],
      },
    ]);
    const { inputSchema, ...tool } = sketchpad.tools[0];
    expect(tools()).toEqual([
      { ...tool, ability: "sketchpad", devices: [{ device: tablet.id, inputSchema }] },
    ]);
    expect(await call(tablet.id)).toEqual({
      content: [{ type: "text", text: '{"drawn":{"length":3}}' }],
      structuredContent: { drawn: { length: 3 } },
    });
    expect(tablet.received).toEqual([{ tool: "sketch.draw", args: { length: 3 } }]);
  });

  it("gives a tool that two devices have once, and none for an ability that is off", () => {
    const [one, two] = [node.signIn(), node.signIn()];
    report(one);
    report(two);
    expect(tools().map(({ name, devices }) => [name, devices.length])).toEqual([
      ["sketch.draw", 2],
    ]);
    report(one, [{ ...sketchpad, on: false }]);
    expect(tools()[0].devices.map(({ device }) => device)).toEqual([two.id]);
    report(two, []);
    expect(tools()).toEqual([]);
  });

  it("reads the report of an app that says no more of a tool than its name", async () => {
    const phone = node.signIn();
    new DeviceConnectionsRepository(testDb.db).report(
      {
        device: { id: phone.id },
        connections: [
          {
            capability: "sketchpad",
            title: "Sketchpad",
            prefix: "sketch",
            personal: true,
            operations: [
              { name: "sketch.list", access: "read" },
              { name: "sketch.draw", access: "write", examples: [{ length: 1 }] },
            ],
            permission: "unknown",
            live: true,
          },
        ],
      },
      Date.now(),
    );
    const schemas = { "sketch.list": {}, "sketch.draw": { examples: [{ length: 1 }] } };
    expect(tools()).toEqual(
      Object.entries(schemas).map(([name, more]) => ({
        name,
        description: "",
        readOnly: name === "sketch.list",
        ability: "sketchpad",
        devices: [{ device: phone.id, inputSchema: { type: "object", ...more } }],
      })),
    );
    await call(phone.id, { any: "thing" });
    expect(phone.received).toHaveLength(1);
  });
});

describe("a call", () => {
  let phone: TestDevice;
  let other: TestDevice;
  beforeEach(() => {
    phone = node.signIn();
    other = node.signIn({ name: "Old iPhone" });
    report(phone);
    report(other);
  });

  it("does not reach a device that is offline, and no other device runs it", async () => {
    phone.online = false;
    expect(await call(phone.id)).toMatchObject({ _tag: "NotRun", reason: "offline" });
    expect(phone.received).toEqual([]);
    expect(other.received).toEqual([]);
  });

  it("is not sent when the ability is off, the tool unknown or the arguments wrong", async () => {
    report(phone, [{ ...sketchpad, on: false }]);
    expect(await call(phone.id)).toMatchObject({ _tag: "NotRun", reason: "off" });
    expect(await call(other.id, {}, "sketch.erase")).toMatchObject({ reason: "unknown_tool" });
    expect(await call(other.id, { length: "long" })).toMatchObject({
      _tag: "NotRun",
      reason: "bad_arguments",
      message: expect.stringContaining("args/length must be number"),
    });
    expect(await call("no-such-id")).toMatchObject({
      reason: "no_such_device",
      message: expect.stringContaining(other.id),
    });
    expect([...phone.received, ...other.received]).toEqual([]);
  });

  it("has no answer when the line is cut after sending, and is not sent again", async () => {
    phone.answer = () => CUT_LINE;
    expect(await call(phone.id)).toMatchObject({ _tag: "NoAnswer" });
    // Rome Node connects again, so a second send would arrive.
    phone.answer = () => "drawn";
    while ((await list()).some(({ online }) => !online))
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(phone.received).toHaveLength(1);
    expect(other.received).toEqual([]);
  });

  it("tells a failure of the device from a refusal", async () => {
    phone.answer = () => new DeviceError("sketch_failed", "The pen is dry.");
    expect(await call(phone.id)).toEqual({
      content: [{ type: "text", text: "sketch_failed: The pen is dry." }],
      isError: true,
    });
    // Turned off on the device after its last report.
    phone.answer = () => new DeviceError("live_off", "Sketchpad is off on this phone.");
    expect(await call(phone.id)).toMatchObject({
      reason: "off",
      message: "Sketchpad is off on this phone.",
    });
    expect(phone.received).toHaveLength(2);
  });

  it("says so when the device was removed from another place", async () => {
    await list();
    node.devices.delete(phone.id);
    expect(await call(phone.id)).toMatchObject({ reason: "no_such_device" });
    expect((await list()).map(({ id }) => id)).toEqual([other.id]);
  });
});

describe("the list", () => {
  it("is Rome Cloud's, and the last one it gave while it is out of reach", async () => {
    const phone = node.signIn();
    const gone = node.signIn();
    report(gone);
    expect(await list()).toHaveLength(2);
    node.devices.delete(gone.id);
    expect((await list()).map(({ id }) => id)).toEqual([phone.id]);
    node.cloud = "down";
    expect((await list()).map(({ id }) => id)).toEqual([phone.id]);
    // It signed in after that list was given.
    const late = node.signIn();
    report(late);
    expect((await list()).map(({ id }) => id)).toEqual([phone.id, late.id]);
  });

  it("says who is offline, and why an online device runs nothing", async () => {
    node.signIn({ online: false });
    node.signIn({ info: { audit: { state: "unavailable" } } });
    expect(await list()).toMatchObject([
      { online: false },
      { online: true, problem: expect.any(String) },
    ]);
  });
});

describe("a phone that signs in again", () => {
  it("has its former ids, after a sign-out and without one", async () => {
    const first = node.signIn();
    report(first, [sketchpad], "install-1");
    // A sign-out reports nothing, and Rome Cloud then lists the id no more.
    report(first, [], "install-1");
    node.devices.delete(first.id);
    expect(await list()).toEqual([]);
    const second = node.signIn();
    report(second, [sketchpad], "install-1");
    expect(await list()).toMatchObject([{ id: second.id, formerIds: [first.id] }]);

    const third = node.signIn();
    report(third, [sketchpad], "install-1");
    // Rome Cloud still lists the second.
    const ids = new Map((await list()).map((device) => [device.id, device.formerIds]));
    expect(ids).toEqual(
      new Map([
        [second.id, undefined],
        [third.id, [first.id, second.id]],
      ]),
    );
    expect(tools()[0].devices.map(({ device }) => device)).toEqual([third.id]);
    expect(await call(second.id)).toMatchObject({
      reason: "no_such_device",
      message: expect.stringContaining(third.id),
    });
    expect(second.received).toEqual([]);
  });

  it("is a new device after a removal, whose former ids lead nowhere", async () => {
    const [first, second] = [node.signIn(), node.signIn()];
    report(first, [sketchpad], "install-1");
    report(second, [sketchpad], "install-1");
    expect(await endOf(devices.remove(second.id))).toBe("done");
    // The app learns only later that it was removed.
    start();
    report(second, [sketchpad], "install-1");
    expect(tools()).toEqual([]);
    const third = node.signIn();
    report(third, [sketchpad], "install-1");
    expect((await list()).flatMap(({ formerIds }) => formerIds ?? [])).toEqual([]);
  });

  it("is a new device after a removal that was confirmed only later", async () => {
    const first = node.signIn();
    report(first, [sketchpad], "install-1");
    report(first, [], "install-1");
    node.devices.delete(first.id);
    expect(await endOf(devices.remove(first.id))).toBe("done");
    const second = node.signIn();
    report(second, [sketchpad], "install-1");
    expect((await list())[0].formerIds).toBeUndefined();
  });

  it("stays one device when its former id is removed", async () => {
    const [first, second, third] = [node.signIn(), node.signIn(), node.signIn()];
    for (const device of [first, second, third]) report(device, [sketchpad], "install-1");
    expect(await endOf(devices.remove(second.id))).toBe("done");
    const now = (await list()).find(({ id }) => id === third.id);
    expect(now).toMatchObject({ formerIds: [first.id], abilities: [{ id: "sketchpad" }] });
  });

  it("is never taken for another phone", async () => {
    const [mine, other] = [node.signIn(), node.signIn()];
    report(mine, [sketchpad], "install-1");
    report(other, [sketchpad], "install-2");
    const again = node.signIn();
    report(again, [sketchpad], "install-1");
    const former = new Map((await list()).map(({ id, formerIds }) => [id, formerIds]));
    expect(former.get(other.id)).toBeUndefined();
    expect(former.get(again.id)).toEqual([mine.id]);
  });
});

describe("a change to the account's list", () => {
  it("renames a device, and refuses a bad name or an unknown device", async () => {
    const phone = node.signIn({ online: false });
    expect(await endOf(devices.rename(phone.id, "Work iPhone"))).toBe("done");
    expect((await list())[0].name).toBe("Work iPhone");
    expect(await endOf(devices.rename(phone.id, " "))).toBe("bad_arguments");
    expect(await endOf(devices.rename(crypto.randomUUID(), "x"))).toBe("no_such_device");
    node.cloud = "down";
    expect(await endOf(devices.rename(phone.id, "Home iPhone"))).toBe("NoAnswer");
    node.cloud = "signed out";
    expect(await endOf(devices.rename(phone.id, "Home iPhone"))).toBe("unavailable");
    expect(await endOf(devices.remove(phone.id))).toBe("unavailable");
  });

  it("turns off the synced data of a removed install, unless another sign-in has it", async () => {
    const [before, now] = [node.signIn(), node.signIn()];
    report(before, [sketchpad], "install-1");
    report(now, [sketchpad], "install-1");
    expect(await endOf(devices.remove(before.id))).toBe("done");
    expect(turnedOff).toEqual([]);
    expect(tools()[0].devices.map(({ device }) => device)).toEqual([now.id]);
    expect(await endOf(devices.remove(now.id))).toBe("done");
    expect(turnedOff).toEqual(["install-1"]);
    expect(await list()).toEqual([]);
  });

  it("counts a removal as done when its answer was lost and the list confirms it", async () => {
    const phone = node.signIn();
    report(phone, [sketchpad], "install-1");
    node.cloud = "down";
    expect(await endOf(devices.remove(phone.id))).toBe("NoAnswer");
    expect(turnedOff).toEqual([]);
    node.cloud = "lose answers";
    expect(await endOf(devices.remove(phone.id))).toBe("done");
    expect(turnedOff).toEqual(["install-1"]);
  });

  it("keeps a device that signed in while another was being removed", async () => {
    const phone = node.signIn();
    report(phone);
    const removal = endOf(devices.remove(phone.id));
    while (node.devices.has(phone.id)) await new Promise((resolve) => setImmediate(resolve));
    const late = node.signIn();
    report(late);
    expect(await removal).toBe("done");
    // The removed one's last report was still on its way.
    report(phone);
    expect(tools()[0].devices.map(({ device }) => device)).toEqual([late.id]);
    const stored = new DeviceConnectionsRepository(testDb.db).list();
    expect(stored.map(({ device }) => device.id)).toEqual([late.id]);
  });

  it("stores the new name with the next report after a rename", async () => {
    const phone = node.signIn();
    await list();
    await endOf(devices.rename(phone.id, " Work iPhone "));
    report(phone);
    expect(new DeviceConnectionsRepository(testDb.db).list()[0].device.name).toBe("Work iPhone");
  });

  it("turns off the synced data of a device that Rome Cloud removed before", async () => {
    const phone = node.signIn();
    report(phone, [sketchpad], "install-1");
    node.devices.delete(phone.id);
    expect(await endOf(devices.remove(phone.id))).toBe("done");
    expect(turnedOff).toEqual(["install-1"]);
    expect(await endOf(devices.remove(phone.id))).toBe("no_such_device");
  });
});
