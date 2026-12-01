import { describe, expect, it, rs } from "@rstest/core";
import {
  deviceFolderErrorReason,
  homeRelativePath,
  publicDeviceFolder,
  readDeviceFolderRules,
  resolveDeviceFolder,
} from "./device-folder.js";

const folder = { deviceId: "mac-1", deviceName: "mac", platform: "macos", path: "/code/rome" };
const listing = (...names: string[]) => ({
  path: "/code/rome",
  parent: "/code",
  entries: names.map((name) => ({ name, type: "file" as const })),
  truncated: false,
});
const printed = (stdout: string) => ({ ok: true as const, result: { exitCode: 0, stdout } });

describe("resolveDeviceFolder", () => {
  it("answers the real path with the device's name and platform", async () => {
    const resolved = await resolveDeviceFolder(
      {
        listFiles: async () => ({ ok: true, folder: listing() }),
        listDevices: async () => ({ devices: [{ id: "mac-1", name: "mac", platform: "macos" }] }),
      },
      "mac-1",
      "~/code/rome",
    );
    expect(resolved).toMatchObject({ ok: true, folder });
  });

  it("passes the listing's error on, and words it for an agent", async () => {
    const resolved = await resolveDeviceFolder(
      { listFiles: async () => ({ ok: false, code: "offline" }), listDevices: async () => null },
      "mac-1",
      "/x",
    );
    expect(resolved).toEqual({ ok: false, code: "offline" });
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

  it("lists a ~ path under home", async () => {
    const listFiles = rs.fn(async () => ({ ok: true as const, folder: listing() }));
    await resolveDeviceFolder({ listFiles, listDevices: async () => null }, "mac-1", "~/code/rome");
    expect(listFiles).toHaveBeenCalledWith("mac-1", "code/rome");
  });
});

describe("readDeviceFolderRules", () => {
  it("reads AGENTS.md before CLAUDE.md, with one exec in the folder", async () => {
    const runAction = rs.fn(async () => printed("rules"));
    const rules = await readDeviceFolderRules(
      { runAction },
      folder,
      listing("CLAUDE.md", "AGENTS.md"),
    );
    expect(rules).toEqual({ file: "AGENTS.md", text: "rules" });
    expect(runAction).toHaveBeenCalledTimes(1);
    expect(runAction).toHaveBeenCalledWith("mac-1", "exec", {
      command: "cat",
      args: ["--", "AGENTS.md"],
      cwd: "/code/rome",
    });
  });

  it("falls back to CLAUDE.md, and asks for no file the listing does not show", async () => {
    const runAction = rs.fn(async () => printed("claude rules"));
    expect(await readDeviceFolderRules({ runAction }, folder, listing("CLAUDE.md"))).toEqual({
      file: "CLAUDE.md",
      text: "claude rules",
    });
    expect(await readDeviceFolderRules({ runAction }, folder, listing("README.md"))).toBeNull();
    expect(runAction).toHaveBeenCalledTimes(1);
  });

  it("reads the whole file, however long", async () => {
    const long = `${"a".repeat(100_000)}é`;
    const rules = await readDeviceFolderRules(
      { runAction: async () => printed(long) },
      folder,
      listing("AGENTS.md"),
    );
    expect(rules?.text).toBe(long);
  });

  it("answers null when the device cannot run it, and tries the next file when one fails", async () => {
    const refused = rs.fn(async () => ({
      ok: false as const,
      code: "computer_use_off",
      message: "off",
    }));
    expect(
      await readDeviceFolderRules(
        { runAction: refused },
        folder,
        listing("AGENTS.md", "CLAUDE.md"),
      ),
    ).toBeNull();
    expect(refused).toHaveBeenCalledTimes(1);
    const runAction = rs
      .fn()
      .mockResolvedValueOnce({ ok: true, result: { exitCode: 1, stdout: "" } })
      .mockResolvedValueOnce(printed("fallback"));
    expect(
      await readDeviceFolderRules({ runAction }, folder, listing("AGENTS.md", "CLAUDE.md")),
    ).toMatchObject({ file: "CLAUDE.md", text: "fallback" });
  });

  it("uses type on Windows", async () => {
    const runAction = rs.fn(async () => printed("rules"));
    await readDeviceFolderRules(
      { runAction },
      { ...folder, platform: "windows", path: "C:\\code" },
      listing("AGENTS.md"),
    );
    expect(runAction).toHaveBeenCalledWith("mac-1", "exec", {
      command: "cmd.exe",
      args: ["/d", "/c", "type", "AGENTS.md"],
      cwd: "C:\\code",
    });
  });
});

it("publicDeviceFolder leaves the rules out", () => {
  expect(publicDeviceFolder({ ...folder, rules: { file: "AGENTS.md", text: "x" } })).toEqual(
    folder,
  );
});
