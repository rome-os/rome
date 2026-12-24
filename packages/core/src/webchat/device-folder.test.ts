import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { Effect } from "effect";
import type { Devices } from "../devices/devices.js";
import { createDevices } from "../devices/index.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { folderAt } from "../test/folder-devices.js";
import {
  CUT_LINE,
  DeviceError,
  startRomeNode,
  type TestDevice,
  type TestRomeNode,
} from "../test/rome-node.js";
import {
  deviceFolderErrorReason,
  devicesWithFolders,
  homeRelativePath,
  listFolder,
  publicDeviceFolder,
  readDeviceFolderRules,
  resolveDeviceFolder,
} from "./device-folder.js";

let node: TestRomeNode;
let testDb: TestDb;
let devices: Devices;

/** Also what a restart of Rome does. */
const start = () => {
  devices = createDevices({
    db: testDb.db,
    turnOffSyncedData: () => {},
    createClient: node.createClient,
  });
};
beforeEach(async () => {
  node = await startRomeNode();
  testDb = createTestDb();
  start();
});
afterEach(async () => {
  await node.close();
  testDb.close();
});

const COMPUTER = { actions: ["system.info", "exec", "fs.list", "fs.mkdir"] };
const OFF = { actions: [] };
const off = () => new DeviceError("computer_use_off", "Let Rome use this Mac is off.");
const signIn = (device: Partial<TestDevice> = {}) =>
  node.signIn({ name: "Mac", platform: "macos", info: COMPUTER, ...device });
const namesWithFolders = async () => (await devicesWithFolders(devices)).map(({ name }) => name);

describe("devicesWithFolders", () => {
  it("goes by what a device lets Rome do, whatever its platform", async () => {
    const tablet = signIn({ name: "Tablet", platform: "slate" });
    node.signIn({ name: "iPhone" });
    expect(await devicesWithFolders(devices)).toEqual([
      { id: tablet.id, name: "Tablet", platform: "slate" },
    ]);
  });

  it("marks a computer that cannot list folders until it is updated", async () => {
    const old = signIn({ name: "Old", info: { actions: ["system.info", "exec"] } });
    // It needs an update too, but not to list folders.
    const older = signIn({ name: "No new folder", info: { actions: ["exec", "fs.list"] } });
    const listed = await devicesWithFolders(devices);
    expect(listed).toHaveLength(2);
    expect(listed).toContainEqual({
      id: old.id,
      name: "Old",
      platform: "macos",
      needsUpdate: true,
    });
    expect(listed).toContainEqual({ id: older.id, name: "No new folder", platform: "macos" });
    old.info = OFF;
    expect(await namesWithFolders()).toEqual(["No new folder"]);
  });

  it("keeps a computer that is offline, also after a restart, and leaves out one switched off", async () => {
    const mac = signIn();
    expect(await namesWithFolders()).toEqual(["Mac"]);
    mac.online = false;
    start();
    expect(await namesWithFolders()).toEqual(["Mac"]);
    Object.assign(mac, { online: true, info: OFF });
    expect(await namesWithFolders()).toEqual([]);
  });
});

describe("listFolder", () => {
  const errorOf = async (device: TestDevice) => {
    const listed = await listFolder(devices, device.id, "/code");
    return listed.ok ? undefined : listed.code;
  };

  it("lists a folder of a computer that Rome has not asked anything yet", async () => {
    const mac = signIn({ answer: () => folderAt("/code") });
    expect(await listFolder(devices, mac.id, "/code")).toEqual({
      ok: true,
      folder: folderAt("/code"),
    });
  });

  it("says why it cannot", async () => {
    expect(await errorOf(signIn({ online: false }))).toBe("offline");
    expect(await errorOf(signIn({ info: { actions: ["system.info", "exec"] } }))).toBe(
      "upgrade_required",
    );
    expect(await errorOf(signIn({ info: OFF, answer: off }))).toBe("unavailable");
    expect(
      await errorOf(signIn({ answer: () => new DeviceError("not_found", "No folder.") })),
    ).toBe("not_found");
    expect(await errorOf(signIn({ answer: () => ({ path: 1 }) }))).toBe("unavailable");
    const removed = signIn();
    node.devices.delete(removed.id);
    expect(await errorOf(removed)).toBe("offline");
  });

  it("asks once when the answer is lost", async () => {
    const mac = signIn({ answer: () => CUT_LINE });
    expect(await errorOf(mac)).toBe("unavailable");
    expect(mac.received).toHaveLength(1);
  });
});

describe("resolveDeviceFolder", () => {
  it("answers the real path with the device's name and platform", async () => {
    const mac = signIn({ answer: () => folderAt("/Users/ray/code/rome") });
    expect(await resolveDeviceFolder(devices, mac.id, "~/code/rome")).toMatchObject({
      ok: true,
      folder: {
        deviceId: mac.id,
        deviceName: "Mac",
        platform: "macos",
        path: "/Users/ray/code/rome",
      },
    });
    // The device resolves a path against home and expands no `~`.
    expect(mac.received).toEqual([{ tool: "fs.list", args: { path: "code/rome" } }]);
  });

  it("names the device also when the first list came before Rome could reach devices", async () => {
    const mac = signIn({ answer: () => folderAt("/code") });
    let lists = 0;
    const late = {
      ...devices,
      list: () => Effect.suspend(() => (lists++ === 0 ? Effect.succeed([]) : devices.list())),
    };
    expect(await resolveDeviceFolder(late, mac.id, "/code")).toMatchObject({
      folder: { deviceName: "Mac", platform: "macos" },
    });
  });

  it("passes the listing's error on, and words it for an agent", async () => {
    const mac = signIn({ online: false });
    expect(await resolveDeviceFolder(devices, mac.id, "/x")).toEqual({
      ok: false,
      code: "offline",
    });
    expect(deviceFolderErrorReason("offline")).toBe("the device is offline");
    expect(deviceFolderErrorReason("unavailable")).toContain("remote execution turned off");
  });
});

describe("homeRelativePath", () => {
  it("drops a leading ~, since the device resolves paths against home with no shell", () => {
    expect(homeRelativePath("~/code/rome")).toBe("code/rome");
    expect(homeRelativePath("~\\code")).toBe("code");
    expect(homeRelativePath("~")).toBeUndefined();
    expect(homeRelativePath("~/")).toBeUndefined();
    expect(homeRelativePath("/Users/ray/code")).toBe("/Users/ray/code");
    expect(homeRelativePath("~ray/code")).toBe("~ray/code");
  });
});

describe("readDeviceFolderRules", () => {
  /** A computer whose folder holds `files`, and which has only `program`. */
  const holding = (files: Record<string, string>, program = "cat") =>
    signIn({
      answer: (_tool, args) => {
        const { command, args: words } = args as { command: string; args: string[] };
        if (command !== program) return new DeviceError("exec_failed", "Could not start it.");
        const text = files[words.at(-1) ?? ""];
        return text === undefined ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: text };
      },
    });
  const read = (device: TestDevice, ...listed: string[]) =>
    readDeviceFolderRules(
      devices,
      { deviceId: device.id, deviceName: "Mac", platform: null, path: "/code" },
      folderAt("/code", ...listed),
    );

  it("reads AGENTS.md before CLAUDE.md, with one exec in the folder", async () => {
    const mac = holding({ "AGENTS.md": "rules", "CLAUDE.md": "other" });
    expect(await read(mac, "CLAUDE.md", "AGENTS.md")).toEqual({ file: "AGENTS.md", text: "rules" });
    expect(mac.received).toEqual([
      { tool: "exec", args: { command: "cat", args: ["--", "AGENTS.md"], cwd: "/code" } },
    ]);
  });

  it("falls back to CLAUDE.md, and asks for no file the listing does not show", async () => {
    const mac = holding({ "CLAUDE.md": "claude rules" });
    expect(await read(mac, "README.md")).toBeNull();
    expect(mac.received).toEqual([]);
    const claude = { file: "CLAUDE.md", text: "claude rules" };
    expect(await read(mac, "CLAUDE.md")).toEqual(claude);
    expect(await read(mac, "AGENTS.md", "CLAUDE.md")).toEqual(claude);
  });

  it("reads the whole file, however long", async () => {
    const long = `${"a".repeat(100_000)}é`;
    expect((await read(holding({ "AGENTS.md": long }), "AGENTS.md"))?.text).toBe(long);
  });

  it("uses type on a computer without cat", async () => {
    const pc = holding({ "AGENTS.md": "rules" }, "cmd.exe");
    expect(await read(pc, "AGENTS.md")).toEqual({ file: "AGENTS.md", text: "rules" });
    expect(pc.received.at(-1)?.args).toEqual({
      command: "cmd.exe",
      args: ["/d", "/c", "type", "AGENTS.md"],
      cwd: "/code",
    });
  });

  it("answers null after one try when the computer refuses", async () => {
    const mac = signIn({ answer: off });
    expect(await read(mac, "AGENTS.md", "CLAUDE.md")).toBeNull();
    expect(mac.received).toHaveLength(1);
  });
});

it("publicDeviceFolder leaves the rules out", () => {
  const folder = { deviceId: "mac-1", deviceName: "mac", platform: "macos", path: "/code" };
  expect(publicDeviceFolder({ ...folder, rules: { file: "AGENTS.md", text: "x" } })).toEqual(
    folder,
  );
});
