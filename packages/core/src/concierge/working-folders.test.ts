import { describe, expect, it } from "@rstest/core";
import type { WorkingFolder } from "@rome/api-types/concierge";
import { folderAt, folderDevices, OFFLINE } from "../test/folder-devices.js";
import {
  applyFolderChanges,
  checkWorkingFolders,
  removalKeys,
  sameLocations,
  workingFoldersBlock,
} from "./working-folders.js";

const projectPaths = async () => ["default", "rome-oss", "apps/notes"];
const devices = (offline = false) =>
  folderDevices((_tool, { path }) => (offline ? OFFLINE : folderAt(`/real${path}`)));

describe("checkWorkingFolders", () => {
  it("stores projects by their path under the root and device folders by their real path", async () => {
    const checks = { projectPaths, devices: devices() };
    expect(
      await checkWorkingFolders(
        [
          { kind: "project", path: "apps/notes" },
          { kind: "device", deviceId: "mac-1", path: "/code/rome" },
        ],
        [],
        checks,
      ),
    ).toEqual([
      { kind: "project", path: "apps/notes" },
      {
        kind: "device",
        deviceId: "mac-1",
        deviceName: "MacBook",
        platform: "macos",
        path: "/real/code/rome",
      },
    ]);
  });

  it("keeps a device folder already listed without asking its device, and checks a new one", async () => {
    const kept: WorkingFolder = {
      kind: "device",
      deviceId: "mac-1",
      deviceName: "MacBook",
      platform: "macos",
      path: "/code/rome",
    };
    const offline = devices(true);
    expect(
      await checkWorkingFolders(
        [
          { kind: "project", path: "rome-oss" },
          { kind: "device", deviceId: "mac-1", path: "/code/rome" },
        ],
        [kept],
        { projectPaths, devices: offline },
      ),
    ).toEqual([{ kind: "project", path: "rome-oss" }, kept]);
    expect(offline.callTool).not.toHaveBeenCalled();
    await expect(
      checkWorkingFolders([kept, { kind: "device", deviceId: "mac-1", path: "/new" }], [kept], {
        projectPaths,
        devices: offline,
      }),
    ).rejects.toThrow(
      'workingFolders[1]: cannot use "/new" on device mac-1: the device is offline',
    );
  });

  it("keeps a listed project that was deleted, so each of two can be removed", async () => {
    const gone: WorkingFolder = { kind: "project", path: "gone" };
    const current: WorkingFolder[] = [gone, { kind: "project", path: "gone-too" }];
    expect(await checkWorkingFolders([gone], current, { projectPaths })).toEqual([gone]);
    await expect(checkWorkingFolders([gone], [], { projectPaths })).rejects.toThrow(
      'No project "gone"',
    );
  });

  it("refuses what it cannot store, naming the entry", async () => {
    const checks = { projectPaths, devices: devices() };
    await expect(checkWorkingFolders("x", [], checks)).rejects.toThrow("must be a list");
    await expect(
      checkWorkingFolders([{ kind: "project", path: "nowhere" }], [], checks),
    ).rejects.toThrow('No project "nowhere"');
    await expect(
      checkWorkingFolders([{ kind: "project", path: "../etc" }], [], checks),
    ).rejects.toThrow("Invalid project");
    await expect(checkWorkingFolders([{ kind: "file", path: "/x" }], [], checks)).rejects.toThrow(
      'workingFolders[0].kind must be "project" or "device"',
    );
    await expect(checkWorkingFolders([{ kind: "device", path: "/x" }], [], checks)).rejects.toThrow(
      "workingFolders[0].deviceId is required",
    );
    await expect(
      checkWorkingFolders(
        Array.from({ length: 21 }, () => ({ kind: "project", path: "rome-oss" })),
        [],
        checks,
      ),
    ).rejects.toThrow("at most 20");
    await expect(
      checkWorkingFolders([{ kind: "device", deviceId: "mac-1", path: "/x" }], [], {
        projectPaths,
      }),
    ).rejects.toThrow("no device connection");
  });

  it("keeps one entry for the same place, and stores only its location", async () => {
    expect(
      await checkWorkingFolders(
        [
          { kind: "project", path: "rome-oss", note: "ignored" },
          { kind: "project", path: "rome-oss" },
        ],
        [],
        { projectPaths },
      ),
    ).toEqual([{ kind: "project", path: "rome-oss" }]);
  });
});

describe("workingFoldersBlock", () => {
  it("lists each folder with the chat_start argument that picks it", () => {
    expect(
      workingFoldersBlock("t1", [
        { kind: "project", path: "rome-oss" },
        {
          kind: "device",
          deviceId: "mac-1",
          deviceName: "MacBook",
          platform: "macos",
          path: "/code/<rome>",
        },
      ]),
    ).toBe(
      [
        '<working_folders chat="t1">',
        '- Rome project "rome-oss": chat_start project="rome-oss"',
        '- folder "/code/‹rome›" on device "MacBook": chat_start deviceFolder={"deviceId":"mac-1","path":"/code/‹rome›"}',
        "</working_folders>",
      ].join("\n"),
    );
    expect(workingFoldersBlock("t1", [])).toBe('<working_folders chat="t1"/>');
  });
});

describe("sameLocations", () => {
  const stored = [
    { kind: "project" as const, path: "rome-oss" },
    { kind: "device" as const, deviceId: "mac-1", deviceName: "Mac", platform: null, path: "/x" },
  ];
  it("matches the same places in the same order, whatever else an entry carries", () => {
    expect(
      sameLocations(
        [
          { kind: "project", path: "rome-oss", note: "old" },
          { kind: "device", deviceId: "mac-1", path: "/x" },
        ],
        stored,
      ),
    ).toBe(true);
    expect(sameLocations([stored[1], stored[0]], stored)).toBe(false);
    expect(sameLocations([stored[0]], stored)).toBe(false);
    expect(sameLocations("x", stored)).toBe(false);
  });
});

describe("applyFolderChanges", () => {
  const site = { kind: "project" as const, path: "site" };
  const notes = { kind: "project" as const, path: "notes" };
  const mac = {
    kind: "device" as const,
    deviceId: "mac-1",
    deviceName: "Mac",
    platform: null,
    path: "/code",
  };
  it("takes the named folders out, adds new ones at the end, and keeps the rest", () => {
    const remove = removalKeys([{ kind: "device", deviceId: "mac-1", path: "/code" }]);
    expect(applyFolderChanges([site, mac], [notes, site], remove)).toEqual({
      next: [site, notes],
      missing: [],
    });
  });
  it("says which removals name no stored folder", () => {
    const remove = removalKeys([{ kind: "project", path: "gone" }]);
    expect(applyFolderChanges([site], [], remove).missing).toHaveLength(1);
  });
  it("refuses a removal that names no location", () => {
    expect(() => removalKeys([{ kind: "device", path: "/x" }])).toThrow(
      "removeWorkingFolders[0].deviceId is required",
    );
    expect(() => removalKeys("x")).toThrow("must be a list");
  });
});
