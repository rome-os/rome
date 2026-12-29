// The promises of Devices (devices.ts), against a real Rome Node whose Rome
// Cloud, gateway and devices are the test's.

import { createHash, randomFillSync } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { abilitiesOf } from "@rome-os/node-core";
import { CallerConfigurationError, DaemonVersionError } from "@rome-os/node-core/client";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { Effect, Result } from "effect";
import { createTestDb, type TestDb } from "../test/db.js";
import {
  CUT_LINE,
  DeviceError,
  startRomeNode,
  type TestDevice,
  type TestRomeNode,
  WithBytes,
} from "../test/rome-node.js";
import type { DeviceReport, Devices } from "./devices.js";
import { createDevices } from "./index.js";
import { failureOf } from "./outcomes.js";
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
        lastSeenAt: expect.any(String),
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

describe("when Rome Node cannot be used", () => {
  const broken = (error: Error) => {
    const fail = () => Promise.reject(error);
    return createDevices({
      db: testDb.db,
      turnOffSyncedData: () => {},
      createClient: () => ({
        ...node.createClient(),
        run: fail,
        runBinary: fail,
        copy: fail,
        listDevices: fail,
        renameDevice: fail,
        getConnectionStatus: async () => null,
      }),
    });
  };

  it.each([
    [new CallerConfigurationError("not_configured", "private path"), "not linked to Rome Cloud"],
    [new DaemonVersionError(), "has to be restarted"],
    [new Error("private path"), "can start it in Settings › Devices"],
  ])("a call says why, and the step that helps (%s)", async (error, words) => {
    const phone = node.signIn();
    report(phone);
    devices = broken(error);
    const unavailable = { reason: "unavailable", message: expect.stringContaining(words) };
    for (const device of [phone.id, "not-listed"])
      expect(await call(device)).toMatchObject({ _tag: "NotRun", ...unavailable });
    expect(phone.received).toEqual([]);
  });

  it("does not blame Rome Node when Rome Cloud is out of reach", async () => {
    node.cloud = "down";
    expect(await call("not-listed")).toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining("the list of devices from Rome Cloud"),
    });
  });

  it("says so for an app window too, whose errors the client answers", () => {
    const at = { device: "Mac", tool: "computer.act" };
    const words = (code: string, details: Record<string, unknown>) =>
      failureOf({ code, message: "", kind: "unavailable", details }, at);
    expect(words("not_configured", { code: "not_configured" })).toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining("not linked to Rome Cloud"),
    });
    expect(words("gateway_unavailable", { code: "daemon_version_mismatch" })).toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining("has to be restarted"),
    });
  });
});

describe("why an ability is off", () => {
  const whyOf = async () => (await list())[0].abilities[0].offBecause;

  it("stays as the device said it, after a restart too", async () => {
    const phone = node.signIn();
    for (const offBecause of ["not_allowed", "switched_off", undefined] as const) {
      report(phone, [{ ...sketchpad, on: false, ...(offBecause ? { offBecause } : {}) }]);
      start();
      expect(await whyOf()).toBe(offBecause);
      expect(await call(phone.id)).toMatchObject({ _tag: "NotRun", reason: "off" });
    }
    report(phone);
    expect(await whyOf()).toBeUndefined();
  });
});

describe("whether an ability reads the person's own data", () => {
  it("is what the device last said, and absent when it does not say", async () => {
    const phone = node.signIn();
    for (const personal of [true, false, undefined]) {
      report(phone, [{ ...sketchpad, ...(personal === undefined ? {} : { personal }) }]);
      start();
      expect((await list())[0].abilities[0].personal).toBe(personal);
    }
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

  it("is checked by the JSON Schema version the tool declares", async () => {
    const [tool] = sketchpad.tools;
    const declare = ($schema: string) =>
      report(phone, [
        { ...sketchpad, tools: [{ ...tool, inputSchema: { ...tool.inputSchema, $schema } }] },
      ]);
    phone.answer = () => ({});

    declare("http://json-schema.org/draft-07/schema#");
    expect(await call(phone.id, { length: "long" })).toMatchObject({ reason: "bad_arguments" });
    expect(phone.received).toEqual([]);

    // Rome cannot check this one, so it leaves the check to the device.
    declare("http://json-schema.org/draft-04/schema#");
    await call(phone.id, { length: "long" });
    expect(phone.received).toEqual([{ tool: "sketch.draw", args: { length: "long" } }]);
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
    // Refused by its system after its last report.
    phone.answer = () => new DeviceError("not_connected", "Turn it on in the Rome app.");
    expect(await call(phone.id)).toMatchObject({
      reason: "off",
      message: expect.stringContaining("allows it in that device's own settings"),
    });
    expect(phone.received).toHaveLength(3);
  });

  it("says so when the device was removed from another place", async () => {
    await list();
    node.devices.delete(phone.id);
    expect(await call(phone.id)).toMatchObject({ reason: "no_such_device" });
    expect((await list()).map(({ id }) => id)).toEqual([other.id]);
  });
});

describe("a computer, which is asked", () => {
  /** What the installed version answers to `system.info`. */
  const linux = (more: Record<string, unknown> = {}) => ({
    name: "Build server",
    platform: "linux",
    actions: ["system.info", "exec", "fs.list", "fs.mkdir"],
    frameVersion: 1,
    transferVersion: 1,
    capabilities: [{ id: "computer_use", state: "off", sessionApi: 8 }],
    audit: { state: "ok" },
    ...more,
  });
  const switchedOff = { name: "Build server", platform: "linux", actions: [], computerUse: false };
  const computer = (more: Partial<TestDevice> = {}) =>
    node.signIn({ name: "Build server", platform: "linux", info: linux(), ...more });
  const names = () => tools().map(({ name }) => name);
  const ls = { command: "ls" };

  it("has the tools it names, once the list was read, also after a restart", async () => {
    const server = computer();
    expect(await list()).toMatchObject([
      { online: true, abilities: [{ id: "commands_and_files", on: true }] },
    ]);
    const all = ["exec", "fs.list", "fs.read", "fs.write", "fs.mkdir"];
    expect(names()).toEqual(all);
    start();
    expect(names()).toEqual(all);
    server.answer = () => ({ exitCode: 1, signal: null, stdout: "", stderr: "no" });
    expect(await call(server.id, ls, "exec")).toMatchObject({
      structuredContent: { exitCode: 1, stderr: "no" },
    });
    expect(await call(server.id, {}, "exec")).toMatchObject({ reason: "bad_arguments" });
    expect(server.received).toEqual([{ tool: "exec", args: ls }]);
  });

  it("keeps an ability whose switch is off, without its tools", async () => {
    const server = computer();
    await list();
    server.info = switchedOff;
    expect(await list()).toMatchObject([
      { abilities: [{ id: "commands_and_files", on: false, offBecause: "switched_off" }] },
    ]);
    expect(tools()).toEqual([]);
    expect(await call(server.id, ls, "exec")).toMatchObject({ _tag: "NotRun", reason: "off" });
    expect(server.received).toEqual([]);

    // Turned on again: a call finds out, without a new list.
    server.info = linux();
    expect(await call(server.id, ls, "exec")).toMatchObject({ content: expect.any(Array) });
    // Turned off after its last answer.
    server.answer = () => new DeviceError("computer_use_off", "It is off.");
    expect(await call(server.id, ls, "exec")).toMatchObject({ reason: "off" });
  });

  it("offers app windows only where the system allows them", async () => {
    const actions = ["system.info", "exec", "computer.getApps", "computer.act"];
    const window = (state: string, sessionApi = 8) => ({
      id: "computer_use",
      state,
      sessionApi,
      personal: true,
    });
    const mac = computer({
      info: linux({ actions, capabilities: [window("needs_permission")] }),
    });
    const why = async () => (await list())[0].abilities.map((each) => [each.id, each.offBecause]);
    expect(await why()).toEqual([
      ["commands_and_files", undefined],
      ["computer_use", "not_allowed"],
    ]);
    // It says so of its windows alone.
    expect((await list())[0].abilities.map(({ personal }) => personal)).toEqual([undefined, true]);
    expect(names()).toEqual(["exec", "fs.read", "fs.write"]);
    mac.info = linux({ actions, capabilities: [window("on")] });
    await list();
    expect(names()).toEqual(["exec", "fs.read", "fs.write", "computer.getApps", "computer.act"]);
    mac.answer = () => new DeviceError("request_timeout", "Input may have run.", "interrupted");
    expect(await call(mac.id, { session: "s", windowId: 1 }, "computer.act")).toMatchObject({
      _tag: "NoAnswer",
    });
    mac.info = linux({ actions, capabilities: [window("not_set_up")] });
    expect((await why())[1]).toEqual(["computer_use", "switched_off"]);
    // An older Mac app gives the same names other arguments.
    mac.info = linux({ actions, capabilities: [window("on", 5)] });
    expect((await why())[1]).toEqual(["computer_use", undefined]);
    expect(names()).toEqual(["exec", "fs.read", "fs.write"]);
  });

  it.each([
    ["the installed version", {}, undefined],
    ["one that cannot list folders", { actions: ["system.info", "exec"] }, true],
    ["one that cannot copy files", { transferVersion: undefined }, true],
    ["a later version", { transferVersion: 2 }, undefined],
    [
      "one with older app windows",
      {
        actions: ["system.info", "exec", "fs.list", "fs.mkdir", "computer.getApps"],
        capabilities: [{ id: "computer_use", state: "on", sessionApi: 5 }],
      },
      true,
    ],
    [
      "one with later app windows",
      {
        actions: ["system.info", "exec", "fs.list", "fs.mkdir", "computer.getApps"],
        capabilities: [{ id: "computer_use", state: "on", sessionApi: 99 }],
      },
      undefined,
    ],
  ])("says whether %s needs an update", async (_version, more, needsUpdate) => {
    computer({ info: linux(more) });
    expect((await list())[0].needsUpdate).toBe(needsUpdate);
  });

  it("needs its update until it is updated, also while offline or switched off", async () => {
    const server = computer({ info: linux({ actions: ["system.info", "exec"] }) });
    const needsUpdate = async () => (await list())[0].needsUpdate;
    expect(await needsUpdate()).toBe(true);
    server.online = false;
    start();
    expect(await needsUpdate()).toBe(true);
    Object.assign(server, { online: true, info: switchedOff });
    expect(await needsUpdate()).toBe(true);
    // A new version describes its abilities, none while it is off.
    server.info = { ...switchedOff, abilities: [] };
    expect(await needsUpdate()).toBeUndefined();
    server.info = linux();
    expect(await needsUpdate()).toBeUndefined();
  });

  it("has what a new version says of itself, before what Rome knows of computers", async () => {
    const later = {
      ...linux({
        actions: ["system.info", "exec", "sketch.draw"],
        // A window contract that Rome does not know, whose tools are described.
        capabilities: [{ id: "computer_use", state: "on", sessionApi: 99 }],
      }),
      abilities: [
        { ...sketchpad, addedLater: true },
        {
          id: "commands_and_files",
          title: "Commands",
          on: true,
          tools: [
            {
              name: "exec",
              description: "Runs a line.",
              readOnly: false,
              inputSchema: { type: "object", required: ["line"] },
            },
            // Its bytes travel in a way that Rome does not know.
            { ...sketchpad.tools[0], name: "fs.stream", bytes: { by: "stream" } },
          ],
        },
        {
          id: "computer_use",
          title: "App windows",
          on: true,
          tools: [{ ...sketchpad.tools[0], name: "computer.getApps" }],
        },
      ],
    };
    const server = computer({ info: later });
    expect((await list())[0].abilities).toMatchObject([
      { id: "commands_and_files", title: "Commands", on: true },
      { id: "computer_use", on: true },
      { id: "sketchpad", title: "Sketchpad", on: true },
    ]);
    expect(names()).toEqual(["exec", "computer.getApps", "sketch.draw"]);
    server.answer = (_tool, args) => ({ drawn: args });
    expect(await call(server.id)).toMatchObject({ structuredContent: { drawn: { length: 3 } } });
    expect(await call(server.id, { line: "ls" }, "exec")).toMatchObject({
      content: expect.any(Array),
    });
    expect(await call(server.id, ls, "exec")).toMatchObject({ reason: "bad_arguments" });
    expect(server.received.map(({ tool }) => tool)).toEqual(["sketch.draw", "exec"]);

    server.info = { ...switchedOff, abilities: [] };
    expect((await list())[0].abilities.map(({ id, on }) => [id, on])).toEqual([
      ["commands_and_files", false],
      ["computer_use", false],
      ["sketchpad", false],
    ]);
    expect(await call(server.id)).toMatchObject({ _tag: "NotRun", reason: "off" });
  });

  it("has the same abilities whether it describes them or only names its actions", async () => {
    const info = linux({
      actions: ["system.info", "exec", "fs.list", "computer.getApps"],
      capabilities: [{ id: "computer_use", state: "needs_permission", sessionApi: 8 }],
    });
    const server = computer({ info });
    const named = [(await list())[0].abilities, tools()];
    server.info = { ...info, abilities: abilitiesOf(info) };
    expect([(await list())[0].abilities, tools()]).toEqual(named);
    expect(named[0]).toHaveLength(2);
  });

  it("falls back to the names of its actions when it describes itself unreadably", async () => {
    computer({ info: linux({ abilities: [{ id: "commands_and_files" }] }) });
    await list();
    expect(names()).toEqual(["exec", "fs.list", "fs.read", "fs.write", "fs.mkdir"]);
  });

  it("has no answer for a command whose answer was lost, which is sent once", async () => {
    const server = computer();
    await list();
    server.answer = () => CUT_LINE;
    expect(await call(server.id, ls, "exec")).toMatchObject({ _tag: "NoAnswer" });
    server.answer = () => ({});
    while ((await list()).some(({ online }) => !online))
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.received).toHaveLength(1);
  });

  it("is asked by the first call to it, and is offline when it cannot be", async () => {
    const server = computer();
    expect(await call(server.id, ls, "exec")).toMatchObject({ content: expect.any(Array) });
    const away = computer({ online: false });
    expect(await call(away.id, ls, "exec")).toMatchObject({ _tag: "NotRun", reason: "offline" });
    expect(away.received).toEqual([]);
  });

  it("leaves what a phone reported as it is", async () => {
    const phone = node.signIn({ info: { actions: ["system.info", "exec"] } });
    report(phone, [sketchpad], "install-1");
    const older = node.signIn({ info: { actions: ["system.info", "sketch.draw"] } });
    report(older);
    await list();
    expect(tools().map(({ name, devices }) => [name, devices.length])).toEqual([
      ["sketch.draw", 2],
    ]);
  });
});

describe("a file of a device", () => {
  /** Where Rome puts files in these tests, and the tests their own. */
  let folder: string;
  let before: string | undefined;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "rome-test-files-"));
    before = process.env.TMPDIR;
    process.env.TMPDIR = folder;
  });
  afterEach(async () => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    await rm(folder, { recursive: true, force: true });
  });

  /** The file that a result names, on Rome's disk. */
  const fileOf = (result: unknown) => {
    const { content } = result as { content: { type: string; uri: string }[] };
    const link = content.find(({ type }) => type === "resource_link");
    return link && fileURLToPath(link.uri);
  };
  const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const mac = (more: Partial<TestDevice> = {}) =>
    node.signIn({
      info: {
        actions: ["system.info", "computer.refresh"],
        transferVersion: 1,
        capabilities: [{ id: "computer_use", state: "on", sessionApi: 8 }],
      },
      ...more,
    });

  it("goes each way whole, larger than one message can be", async () => {
    const machine = await node.signInThisMachine();
    const bytes = randomFillSync(Buffer.alloc(40 * 1024 * 1024));
    const copy = { bytes: bytes.byteLength, sha256: sha256(bytes) };
    const [here, there] = [join(folder, "here.bin"), join(folder, "报告 1.bin")];
    await writeFile(here, bytes);
    expect(await call(machine.id, { file: here, path: there }, "fs.write")).toMatchObject({
      structuredContent: { path: there, ...copy },
    });
    expect(sha256(await readFile(there))).toBe(copy.sha256);

    const read = await call(machine.id, { path: there }, "fs.read");
    expect(read).toMatchObject({
      content: [{ type: "resource_link", name: "报告 1.bin", size: copy.bytes }],
      structuredContent: copy,
    });
    const file = fileOf(read) as string;
    expect(sha256(await readFile(file))).toBe(copy.sha256);
  });

  it("is not kept when the device cannot give or take it", async () => {
    const machine = await node.signInThisMachine();
    const path = join(folder, "missing", "a.txt");
    const read = await call(machine.id, { path }, "fs.read");
    expect(read).toMatchObject({ isError: true });
    expect(JSON.stringify(read)).toContain("not_found");
    const file = join(folder, "a.txt");
    await writeFile(file, "a");
    expect(await call(machine.id, { file, path }, "fs.write")).toMatchObject({ isError: true });
    expect(await readdir(folder)).toEqual(["a.txt"]);
  });

  it("is not sent when Rome has none there", async () => {
    const device = mac();
    for (const file of ["a.txt", folder, join(folder, "a.txt")])
      expect(await call(device.id, { file, path: "/tmp/a.txt" }, "fs.write")).toMatchObject({
        reason: "bad_arguments",
      });
    // Nor when the path on the device is not a full one.
    const file = join(folder, "b.txt");
    await writeFile(file, "b");
    for (const path of ["b.txt", "~/b.txt", "C:b.txt"])
      expect(await call(device.id, { file, path }, "fs.write")).toMatchObject({
        reason: "bad_arguments",
      });
    expect(device.received).toEqual([]);
  });

  it("may have arrived when the line is cut, and is not sent again", async () => {
    const device = mac({ answer: () => CUT_LINE });
    const file = join(folder, "a.txt");
    await writeFile(file, "a");
    expect(await call(device.id, { file, path: "/tmp/a.txt" }, "fs.write")).toMatchObject({
      _tag: "NoAnswer",
    });
    expect(device.received).toHaveLength(1);
    const away = mac({ online: false });
    report(away);
    expect(await call(away.id, { file, path: "/tmp/a.txt" }, "fs.write")).toMatchObject({
      reason: "offline",
    });
  });

  it("is not sent to a computer that was switched off since its last answer", async () => {
    const device = mac();
    await list();
    device.info = { actions: [], computerUse: false };
    const file = join(folder, "a.txt");
    await writeFile(file, "a");
    expect(await call(device.id, { file, path: "/tmp/a.txt" }, "fs.write")).toMatchObject({
      _tag: "NotRun",
      reason: "off",
    });
    expect(device.received).toEqual([]);
  });

  it("is copied to and from a computer that describes its tools", async () => {
    const machine = await node.signInThisMachine();
    const source = join(folder, "a.txt");
    const there = join(folder, "there.txt");
    await writeFile(source, "a");
    await call(machine.id, { file: source, path: there }, "fs.write");
    expect(await readFile(there, "utf8")).toBe("a");
    const back = fileOf(await call(machine.id, { path: there }, "fs.read")) as string;
    expect(await readFile(back, "utf8")).toBe("a");
    // The same answer without the descriptions is an installed version's.
    const described = tools();
    const info = {
      actions: ["system.info", "exec", "fs.list", "fs.mkdir"],
      transferVersion: 1,
    };
    node.devices.delete(machine.id);
    node.signIn({ info });
    await list();
    const words = (all: ReturnType<typeof tools>) => all.map(({ devices: _, ...tool }) => tool);
    expect(words(tools())).toEqual(words(described));
  });

  it.each([
    "computer.refresh",
    "computer.act",
  ])("is the picture that %s of a computer that describes its tools answers", async (tool) => {
    const info = {
      actions: ["system.info", "computer.refresh", "computer.act"],
      capabilities: [{ id: "computer_use", state: "on", sessionApi: 8 }],
    };
    const picture = Buffer.from("a picture");
    const device = mac({
      info: { ...info, abilities: abilitiesOf(info) },
      answer: () => new WithBytes({ windowId: 1 }, picture),
    });
    const result = await call(device.id, { session: "s", windowId: 1, screenshot: true }, tool);
    expect(await readFile(fileOf(result) as string)).toEqual(picture);
  });

  it("is a window's picture, beside the answer's text", async () => {
    const picture = Buffer.from("a picture");
    const device = mac({ answer: () => new WithBytes({ windowId: 1 }, picture) });
    const args = { session: "s", windowId: 1, screenshot: true };
    const result = await call(device.id, args, "computer.refresh");
    expect(result).toMatchObject({
      content: [{ type: "text" }, { type: "resource_link", mimeType: "image/png" }],
      structuredContent: { windowId: 1 },
    });
    const file = fileOf(result) as string;
    expect(await readFile(file)).toEqual(picture);

    device.answer = () => ({ windowId: 1 });
    const plain = await call(device.id, { session: "s" }, "computer.refresh");
    expect(fileOf(plain)).toBeUndefined();
    expect(device.received).toHaveLength(2);
  });
});

describe("the list", () => {
  it("says when each device last reached Rome or Rome Cloud, whichever is later", async () => {
    const [cloudLater, never] = [
      node.signIn({ lastUsedAt: "2126-01-02T03:04:05.000Z" }),
      node.signIn(),
    ];
    report(cloudLater);
    const reported = node.signIn({ lastUsedAt: "2020-01-02T03:04:05.000Z" });
    report(reported);
    const seen = new Map((await list()).map(({ id, lastSeenAt }) => [id, lastSeenAt]));
    expect(seen.get(cloudLater.id)).toBe("2126-01-02T03:04:05.000Z");
    expect(seen.get(never.id)).toBeUndefined();
    expect(Date.parse(seen.get(reported.id)!)).toBeGreaterThan(Date.now() - 60_000);
  });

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

  it("says who is online while another device does not answer", async () => {
    node.signIn();
    node.signIn({ silent: true });
    const listed = await Effect.runPromise(devices.list());
    expect(listed.map(({ online }) => online)).toEqual([true, undefined]);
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
