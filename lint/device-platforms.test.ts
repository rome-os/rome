import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { checkDevicePlatforms } from "./device-platforms.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "device-platforms-"));
  write("package.json", JSON.stringify({ type: "module" }));
  write(
    "tsconfig.json",
    JSON.stringify({ compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext" } }),
  );
  write("src/devices/devices.ts", "export interface Device { platform?: string }\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const check = (listed: Parameters<typeof checkDevicePlatforms>[2] = []) =>
  checkDevicePlatforms(join(root, "src"), join(root, "tsconfig.json"), listed);

const USES_DEVICES = 'import type { Device } from "../devices/devices.js";\n';
const listing = { file: "chat/use.ts", platform: "macos", ticket: "#1", why: "" };

describe("platform names where devices are used", () => {
  it.each([
    'export const f = (d: Device) => d.platform === "ios";',
    "export const f = (d: Device) => /^(android|slate)$/.test(d.platform ?? '');",
    "export const isIPhone = (d: Device) => d;",
    "export const isMacOS = (d: Device) => d;",
    "export const f = (d: Device) => ({ win32: 1 })[d.platform ?? ''];",
    "export const f = (d: Device) => `linux-${d.platform}`;",
  ])("refuses %s", (code) => {
    write("src/chat/use.ts", USES_DEVICES + code);
    expect(check()).toEqual([expect.stringMatching(/^chat\/use\.ts:2 names the platform /)]);
  });

  it("reads the module itself, and code that gets a device another way", () => {
    write("src/devices/index.ts", 'export const phone = "ios";');
    write(
      "src/chat/api.ts",
      'import type { DeviceList } from "@rome/api-types/devices";\nexport const p = "windows";',
    );
    write(
      "src/webchat/device-folder.ts",
      'export type { DeviceFolder } from "@rome/api-types/devices";',
    );
    write(
      "src/chat/folders.ts",
      'import type { DeviceFolder } from "../webchat/device-folder.js";\nexport const p = "macos";',
    );
    write("src/agent/domain/prompt.ts", 'export const p = "linux";');
    expect(check()).toHaveLength(4);
  });

  it("allows comments, text for people, tests, and code that uses no device", () => {
    write(
      "src/chat/use.ts",
      `${USES_DEVICES}// A phone reports ios.\nexport const help = "Open Rome on your iPhone.";`,
    );
    write("src/chat/use.test.ts", `${USES_DEVICES}export const p = "ios";`);
    write("src/desktops/host.ts", 'export const mac = process.platform === "darwin";');
    expect(check()).toEqual([]);
  });

  it("allows a listed platform, and reports a listing that no longer occurs", () => {
    write("src/chat/use.ts", `${USES_DEVICES}export const p = "macos";`);
    expect(check([listing])).toEqual([]);
    write("src/chat/use.ts", USES_DEVICES);
    expect(check([listing])).toEqual([expect.stringContaining("no longer names")]);
  });
});
