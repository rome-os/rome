import { describe, expect, it, rs } from "@rstest/core";
import type { WorkingFolder } from "@rome/api-types/concierge";
import { checkWorkingFolders, workingFoldersBlock } from "./working-folders.js";

const projectPaths = async () => ["default", "rome-oss", "apps/notes"];
const mac = { id: "mac-1", name: "MacBook", platform: "macos" };
const devices = (code?: "offline" | "not_found") => ({
  listFiles: rs.fn(async (_deviceId: string, path?: string) =>
    code
      ? { ok: false as const, code }
      : {
          ok: true as const,
          folder: { path: `/real${path}`, parent: null, entries: [], truncated: false },
        },
  ),
  listDevices: async () => ({ devices: [mac] }),
});

describe("checkWorkingFolders", () => {
  it("stores projects by their path under the root and device folders by their real path", async () => {
    const checks = { projectPaths, devices: devices() };
    expect(
      await checkWorkingFolders(
        [
          { kind: "project", path: "apps/notes", note: " Notes\napp " },
          { kind: "device", deviceId: "mac-1", path: "/code/rome", note: "" },
        ],
        [],
        checks,
      ),
    ).toEqual([
      { kind: "project", path: "apps/notes", note: "Notes app" },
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
    const offline = devices("offline");
    expect(
      await checkWorkingFolders([{ ...kept, note: "Rome" }], [kept], {
        projectPaths,
        devices: offline,
      }),
    ).toEqual([{ ...kept, note: "Rome" }]);
    expect(offline.listFiles).not.toHaveBeenCalled();
    await expect(
      checkWorkingFolders([kept, { kind: "device", deviceId: "mac-1", path: "/new" }], [kept], {
        projectPaths,
        devices: offline,
      }),
    ).rejects.toThrow(
      'workingFolders[1]: cannot use "/new" on device mac-1: the device is offline',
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
        [{ kind: "project", path: "rome-oss", note: "n".repeat(201) }],
        [],
        checks,
      ),
    ).rejects.toThrow("note is too long");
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

  it("keeps one entry for the same place, with the later note", async () => {
    expect(
      await checkWorkingFolders(
        [
          { kind: "project", path: "rome-oss", note: "old" },
          { kind: "project", path: "rome-oss", note: "new" },
        ],
        [],
        { projectPaths },
      ),
    ).toEqual([{ kind: "project", path: "rome-oss", note: "new" }]);
  });
});

describe("workingFoldersBlock", () => {
  it("lists each folder with the chat_start argument that picks it", () => {
    expect(
      workingFoldersBlock("t1", [
        { kind: "project", path: "rome-oss", note: "Rome <main> repo" },
        {
          kind: "device",
          deviceId: "mac-1",
          deviceName: "MacBook",
          platform: "macos",
          path: "/code/rome",
        },
      ]),
    ).toBe(
      [
        '<working_folders chat="t1">',
        '- Rome project "rome-oss": chat_start project="rome-oss" (note: Rome ‹main› repo)',
        '- folder "/code/rome" on device "MacBook": chat_start deviceFolder={"deviceId":"mac-1","path":"/code/rome"}',
        "</working_folders>",
      ].join("\n"),
    );
    expect(workingFoldersBlock("t1", [])).toBe('<working_folders chat="t1"/>');
  });
});
