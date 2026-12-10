import * as os from "node:os" with { rstest: "importActual" };
import { once } from "node:events";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import {
  createHelperPermissionCache,
  helperSupported,
  launchHelper,
  launchPermissionSetup,
  probeHelperPermissions,
} from "./launch.js";
import { ComputerUseError } from "./protocol.js";

// The helper runs only on macOS 14 (Darwin 23) or later. These tests stand in for that Mac.
rs.mock("node:os", () => ({ ...os, release: () => "24.0.0" }));

let root: string;
let helperPath: string;
const platform = process.platform;

/** A stand-in helper: answers the probe, opens the "guide", and echoes on descriptor 3. */
const FAKE_HELPER = `#!/usr/bin/env node
const [mode, ...rest] = process.argv.slice(2);
if (mode === "--check-permissions") {
  process.stdout.write(process.env.FAKE_PERMISSIONS ?? "");
} else if (mode === "--setup-permissions") {
  require("node:fs").writeFileSync(process.env.FAKE_ARGS, JSON.stringify(rest));
  if (process.env.FAKE_SETUP_FAILURE) {
    process.stderr.write(process.env.FAKE_SETUP_FAILURE + "\\n");
    process.exit(1);
  }
  console.log("ready");
} else if (mode === "--serve") {
  const link = new (require("node:net").Socket)({ fd: 3 });
  link.on("data", (data) => link.write(data));
  link.on("end", () => process.exit(0));
}
`;

beforeEach(async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  root = await realpath(await mkdtemp(join(os.tmpdir(), "rome-cu-launch-")));
  helperPath = join(root, "rome-computer-use");
  await writeFile(helperPath, FAKE_HELPER);
  await chmod(helperPath, 0o755);
});

afterEach(async () => {
  Object.defineProperty(process, "platform", { value: platform });
  delete process.env.FAKE_PERMISSIONS;
  delete process.env.FAKE_ARGS;
  delete process.env.FAKE_SETUP_FAILURE;
  await rm(root, { recursive: true, force: true });
});

it("runs only where ScreenCaptureKit window capture is available", () => {
  expect(helperSupported("darwin", "23.0.0")).toBe(true);
  expect(helperSupported("darwin", "22.6.0")).toBe(false);
  expect(helperSupported("linux", "24.0.0")).toBe(false);
});

it.skipIf(platform === "win32")("asks a new helper process for both grants", async () => {
  process.env.FAKE_PERMISSIONS = JSON.stringify({ accessibility: true, screenRecording: false });
  await expect(probeHelperPermissions(helperPath)).resolves.toBe(false);
  process.env.FAKE_PERMISSIONS = JSON.stringify({ accessibility: true, screenRecording: true });
  await expect(probeHelperPermissions(helperPath)).resolves.toBe(true);
  process.env.FAKE_PERMISSIONS = "not json";
  await expect(probeHelperPermissions(helperPath)).resolves.toBeUndefined();
  await expect(probeHelperPermissions(join(root, "missing"))).resolves.toBeUndefined();
});

it.skipIf(platform === "win32")(
  "opens the guide at the pane in the locale and waits until it is ready",
  async () => {
    process.env.FAKE_ARGS = join(root, "args.json");
    await launchPermissionSetup({ helperPath, pane: "screen-recording", locale: "ja-JP" });
    expect(JSON.parse(await readFile(process.env.FAKE_ARGS, "utf8"))).toEqual([
      "screen-recording",
      "--locale",
      "ja-JP",
    ]);
    process.env.FAKE_SETUP_FAILURE = "console_unavailable";
    await expect(launchPermissionSetup({ helperPath })).rejects.toMatchObject({
      code: "console_unavailable",
    });
    await expect(launchPermissionSetup({ helperPath: join(root, "missing") })).rejects.toThrow(
      new ComputerUseError("computer_use_helper_missing"),
    );
  },
);

it.skipIf(platform === "win32")(
  "starts the helper with this end of a socket on its descriptor 3",
  async () => {
    const socket = await launchHelper({ helperPath });
    socket.write("hello");
    const [echo] = await once(socket, "data");
    expect(String(echo)).toBe("hello");
    socket.end();
    await once(socket, "close");
    await expect(launchHelper({ helperPath: join(root, "missing") })).rejects.toMatchObject({
      code: "computer_use_helper_missing",
    });
  },
);

it("coalesces by path and retains raw results and their completion times", async () => {
  let now = 0;
  let resolveProbe!: (value: boolean | undefined) => void;
  const pending = new Promise<boolean | undefined>((resolve) => {
    resolveProbe = resolve;
  });
  const probe = rs.fn(async (): Promise<boolean | undefined> => false).mockReturnValueOnce(pending);
  const cache = createHelperPermissionCache({ probe, now: () => now });
  const check = cache.check(helperPath);
  const forced = cache.check(helperPath, { force: true });
  expect(forced).toBe(check);
  expect(cache.peek(helperPath)).toBeUndefined();
  const otherPath = join(root, "another");
  await expect(cache.check(otherPath)).resolves.toBe(false);
  now = 100;
  resolveProbe(undefined);
  await expect(check).resolves.toBeUndefined();
  expect(cache.peek(helperPath)).toEqual({ result: undefined, checkedAt: 100 });
  expect(cache.peek(otherPath)).toEqual({ result: false, checkedAt: 0 });
  await expect(cache.check(helperPath)).resolves.toBeUndefined();
  expect(probe.mock.calls).toEqual([[helperPath], [otherPath]]);
});

it.each([
  "path",
  "all",
] as const)("ignores superseded probes after %s invalidation", async (scope) => {
  let resolveOldProbe!: (value: boolean) => void;
  const oldProbe = new Promise<boolean>((resolve) => {
    resolveOldProbe = resolve;
  });
  const probe = rs.fn(async () => false).mockReturnValueOnce(oldProbe);
  const cache = createHelperPermissionCache({ probe });
  const listener = rs.fn();
  const unsubscribe = cache.onChange(listener);
  const stale = cache.check(helperPath);
  await Promise.resolve();
  const otherPath = join(root, "another");
  await cache.check(otherPath);
  cache.invalidate(scope === "path" ? helperPath : undefined);
  expect(cache.peek(helperPath)).toBeUndefined();
  expect(cache.peek(otherPath)?.result).toBe(scope === "path" ? false : undefined);
  await expect(cache.check(helperPath)).resolves.toBe(false);
  resolveOldProbe(true);
  await expect(stale).resolves.toBe(true);
  expect(cache.peek(helperPath)?.result).toBe(false);
  expect(listener).toHaveBeenCalledTimes(3);
  unsubscribe();
  cache.invalidate();
  expect(listener).toHaveBeenCalledTimes(3);
});

it.each([
  new DOMException("Probe aborted", "AbortError"),
  new DOMException("Probe timed out", "TimeoutError"),
  Object.assign(new Error("Probe timed out"), { code: "ETIMEDOUT" }),
])("retains the last result on %s and retries before a full TTL", async (failure) => {
  let now = 0;
  const probe = rs
    .fn<() => Promise<boolean | undefined>>()
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce(false);
  const cache = createHelperPermissionCache({ probe, now: () => now });
  await expect(cache.check(helperPath)).resolves.toBe(true);
  now = 30_000;
  await expect(cache.check(helperPath)).resolves.toBe(true);
  expect(cache.peek(helperPath)).toEqual({ result: true, checkedAt: 0 });
  await expect(cache.check(helperPath)).resolves.toBe(true);
  expect(probe).toHaveBeenCalledTimes(2);
  now += 2_000;
  await expect(cache.check(helperPath)).resolves.toBe(false);
  expect(cache.peek(helperPath)).toEqual({ result: false, checkedAt: now });
});

it("clears a cached grant after a failed probe", async () => {
  let now = 0;
  const probe = rs
    .fn<() => Promise<boolean | undefined>>()
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(new SyntaxError("Invalid permissions JSON"));
  const cache = createHelperPermissionCache({ probe, now: () => now });
  await expect(cache.check(helperPath)).resolves.toBe(true);
  now = 30_000;
  await expect(cache.check(helperPath)).resolves.toBeUndefined();
  expect(cache.peek(helperPath)).toEqual({ result: undefined, checkedAt: now });
  await expect(cache.check(helperPath)).resolves.toBeUndefined();
  expect(probe).toHaveBeenCalledTimes(2);
});
