import * as childProcess from "node:child_process" with { rstest: "importActual" };
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import {
  createHelperPermissionCache,
  launchPermissionSetup,
  probeHelperPermissions,
  setComputerUseOptIn,
  stagedHelperPath,
} from "../host.js";
import { createProbeBundleVerifier, verifyProbeBundle } from "./launch.js";
import { ComputerUseError } from "./protocol.js";

const execFile = rs.hoisted(() => rs.fn());
rs.mock("node:child_process", () => ({ ...childProcess, execFile }));

let root: string;
let appPath: string;

beforeEach(async () => {
  execFile.mockReset().mockImplementation(childProcess.execFile);
  root = await realpath(await mkdtemp(join(tmpdir(), "rome-setup-test-")));
  appPath = join(root, "Rome Computer Use.app");
  await mkdir(join(appPath, "Contents/MacOS"), { recursive: true });
  const executable = join(appPath, "Contents/MacOS/RomeComputerUse");
  await writeFile(executable, "");
  await chmod(executable, 0o700);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function optionValue(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) throw new Error(`missing ${flag}`);
  return args[index + 1]!;
}

it("verifies the helper and waits for readiness through LaunchServices", async () => {
  const verifyBundle = rs.fn();
  const launcher = rs.fn(async (args: string[]) => {
    await writeFile(optionValue(args, "--stdout"), "ready\n");
  });
  await launchPermissionSetup({
    appPath,
    pane: "screen-recording",
    locale: "zh-TW",
    verifyBundle,
    launcher,
  });
  expect(verifyBundle).toHaveBeenCalledWith(appPath, expect.any(AbortSignal));
  expect(launcher).toHaveBeenCalledWith(
    [
      "-n",
      "--stdout",
      expect.stringMatching(/stdout\.txt$/),
      "--stderr",
      expect.stringMatching(/stderr\.txt$/),
      "-a",
      appPath,
      "--args",
      "--setup-permissions",
      "screen-recording",
      "--locale",
      "zh-TW",
    ],
    expect.any(AbortSignal),
  );
  await launchPermissionSetup({ appPath, verifyBundle, launcher });
  expect(launcher).toHaveBeenLastCalledWith(
    [
      "-n",
      "--stdout",
      expect.stringMatching(/stdout\.txt$/),
      "--stderr",
      expect.stringMatching(/stderr\.txt$/),
      "-a",
      appPath,
      "--args",
      "--setup-permissions",
    ],
    expect.any(AbortSignal),
  );
});

it("surfaces helper-side startup failures and timeouts to callers", async () => {
  const verifyBundle = rs.fn();
  await expect(
    launchPermissionSetup({
      appPath,
      verifyBundle,
      launcher: async (args) => {
        await writeFile(optionValue(args, "--stderr"), "invalid_request\n");
      },
    }),
  ).rejects.toMatchObject({ code: "invalid_request" });
  await expect(
    launchPermissionSetup({
      appPath,
      verifyBundle,
      launcher: async (args) => {
        await writeFile(optionValue(args, "--stderr"), "permission_setup_unavailable\n");
      },
    }),
  ).rejects.toMatchObject({ code: "internal_error" });
  await expect(
    launchPermissionSetup({
      appPath,
      verifyBundle,
      startupTimeoutMs: 60,
      launcher: async () => {},
    }),
  ).rejects.toMatchObject({ code: "startup_timeout" });
  await expect(
    launchPermissionSetup({
      appPath,
      verifyBundle,
      launcher: async (args) => {
        await writeFile(optionValue(args, "--stderr"), "AppKit diagnostic warning\n");
        await writeFile(optionValue(args, "--stdout"), "ready\n");
      },
    }),
  ).resolves.toBeUndefined();
});

it("never launches an invalid bundle or when verification is aborted", async () => {
  const launcher = rs.fn();
  const verifyBundle = rs.fn(() => {
    throw new Error("signature check failed");
  });
  await expect(launchPermissionSetup({ appPath, launcher, verifyBundle })).rejects.toMatchObject({
    code: "invalid_helper_bundle",
  });
  const abort = new AbortController();
  const stop = new Error("setup cancelled");
  await expect(
    launchPermissionSetup({
      appPath,
      launcher,
      verifyBundle: () => abort.abort(stop),
      signal: abort.signal,
    }),
  ).rejects.toBe(stop);
  expect(launcher).not.toHaveBeenCalled();
});

it("rejects an unsigned helper by default", async () => {
  const launcher = rs.fn();
  await expect(launchPermissionSetup({ appPath, launcher })).rejects.toMatchObject({
    code: "invalid_helper_bundle",
  });
  expect(launcher).not.toHaveBeenCalled();
});

it("rejects a staged path redirected after discovery, even to a valid helper", async () => {
  rs.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", root);
  try {
    const staged = stagedHelperPath(root);
    await mkdir(dirname(staged), { recursive: true });
    await symlink(appPath, staged, "junction");
    const launcher = rs.fn();
    await expect(
      launchPermissionSetup({ appPath: staged, verifyBundle: () => {}, launcher }),
    ).rejects.toMatchObject({ code: "invalid_helper_bundle" });
    expect(launcher).not.toHaveBeenCalled();
  } finally {
    rs.unstubAllEnvs();
  }
});

it("coalesces by path and retains raw results and their completion times", async () => {
  let now = 0;
  let resolveProbe!: (value: boolean | undefined) => void;
  const pending = new Promise<boolean | undefined>((resolve) => {
    resolveProbe = resolve;
  });
  const probe = rs.fn(async (): Promise<boolean | undefined> => false).mockReturnValueOnce(pending);
  const cache = createHelperPermissionCache({ probe, now: () => now });
  const check = cache.check(appPath);
  const forced = cache.check(appPath, { force: true });
  expect(forced).toBe(check);
  expect(cache.peek(appPath)).toBeUndefined();
  const otherPath = join(root, "another.app");
  await expect(cache.check(otherPath)).resolves.toBe(false);
  now = 100;
  resolveProbe(undefined);
  await expect(check).resolves.toBeUndefined();
  expect(cache.peek(appPath)).toEqual({ result: undefined, checkedAt: 100 });
  expect(cache.peek(otherPath)).toEqual({ result: false, checkedAt: 0 });
  await expect(cache.check(appPath)).resolves.toBeUndefined();
  expect(probe.mock.calls).toEqual([[appPath], [otherPath]]);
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
  const stale = cache.check(appPath);
  await Promise.resolve();
  const otherPath = join(root, "another.app");
  await cache.check(otherPath);
  cache.invalidate(scope === "path" ? appPath : undefined);
  expect(cache.peek(appPath)).toBeUndefined();
  expect(cache.peek(otherPath)?.result).toBe(scope === "path" ? false : undefined);
  await expect(cache.check(appPath)).resolves.toBe(false);
  resolveOldProbe(true);
  await expect(stale).resolves.toBe(true);
  expect(cache.peek(appPath)?.result).toBe(false);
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
  await expect(cache.check(appPath)).resolves.toBe(true);
  now = 30_000;
  await expect(cache.check(appPath)).resolves.toBe(true);
  expect(cache.peek(appPath)).toEqual({ result: true, checkedAt: 0 });
  await expect(cache.check(appPath)).resolves.toBe(true);
  expect(probe).toHaveBeenCalledTimes(2);
  now += 2_000;
  await expect(cache.check(appPath)).resolves.toBe(false);
  expect(cache.peek(appPath)).toEqual({ result: false, checkedAt: now });
});

it.each([
  new ComputerUseError("invalid_helper_bundle"),
  new SyntaxError("Invalid permissions JSON"),
])("clears a cached grant after %s", async (failure) => {
  let now = 0;
  const probe = rs
    .fn<() => Promise<boolean | undefined>>()
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(failure);
  const cache = createHelperPermissionCache({ probe, now: () => now });
  await expect(cache.check(appPath)).resolves.toBe(true);
  now = 30_000;
  await expect(cache.check(appPath)).resolves.toBeUndefined();
  expect(cache.peek(appPath)).toEqual({ result: undefined, checkedAt: now });
  await expect(cache.check(appPath)).resolves.toBeUndefined();
  expect(probe).toHaveBeenCalledTimes(2);
});

it("skips verification and LaunchServices when a permission probe is called before opt-in", async () => {
  rs.stubEnv("HOME", root);
  try {
    const missing = join(root, "missing.app");
    await expect(probeHelperPermissions(missing)).resolves.toBeUndefined();
    setComputerUseOptIn(true, { home: root });
    await expect(probeHelperPermissions(missing)).rejects.toMatchObject({
      code: "invalid_helper_bundle",
    });
  } finally {
    rs.unstubAllEnvs();
  }
});

it("shares successful probe signature checks by canonical path within the TTL", async () => {
  let now = 0;
  const verify = rs.fn(async () => {});
  const { verifyPath: verifyProbe } = createProbeBundleVerifier({
    verify,
    now: () => now,
    ttlMs: 100,
  });
  const alias = join(root, "alias.app");
  const options = AbortSignal.timeout(5000);
  await symlink(appPath, alias);
  await expect(verifyProbe(alias, options)).resolves.toMatchObject({ app: appPath });
  await expect(verifyProbe(appPath, options)).resolves.toMatchObject({ app: appPath });
  expect(verify).toHaveBeenCalledExactlyOnceWith(appPath, options);

  now = 100;
  await verifyProbe(alias, options);
  expect(verify).toHaveBeenCalledTimes(2);
});

it("invalidates the probe signature cache for nested changes and never caches a failure", async () => {
  const verify = rs.fn(async () => {});
  const { verifyPath: verifyProbe } = createProbeBundleVerifier({ verify });
  const signal = AbortSignal.timeout(5000);
  const directory = join(appPath, "Contents", "Resources");
  await mkdir(directory);
  const resource = join(directory, "asset");
  await writeFile(resource, "first");
  await verifyProbe(appPath, signal);
  await writeFile(resource, "other");
  verify.mockRejectedValueOnce(new Error("signature mismatch"));
  await expect(verifyProbe(appPath, signal)).rejects.toMatchObject({
    code: "invalid_helper_bundle",
  });
  await verifyProbe(appPath, signal);
  await verifyProbe(appPath, signal);
  expect(verify).toHaveBeenCalledTimes(3);

  const link = join(directory, "link");
  await symlink("asset", link);
  await verifyProbe(appPath, signal);
  await rm(link);
  await symlink("../Info.plist", link);
  await verifyProbe(appPath, signal);
  await rm(resource);
  await verifyProbe(appPath, signal);
  expect(verify).toHaveBeenCalledTimes(6);
});

it.each([
  ["internal", "MacOS/RomeComputerUse", 1],
  ["external", "../../asset", 2],
  ["broken", "missing", 2],
] as const)("verifies an %s symlink on the expected number of calls", async (_kind, target, calls) => {
  await writeFile(join(root, "asset"), "external resource");
  await symlink(target, join(appPath, "Contents", "link"));
  const verify = rs.fn(async () => {});
  const { verifyPath } = createProbeBundleVerifier({ verify });
  const signal = AbortSignal.timeout(5000);
  await verifyPath(appPath, signal);
  await verifyPath(appPath, signal);
  expect(verify).toHaveBeenCalledTimes(calls);
});

it("does not cache a signature for a group-writable bundle root", async () => {
  await chmod(appPath, 0o775);
  const verify = rs.fn(async () => {});
  const { verifyPath } = createProbeBundleVerifier({ verify });
  const signal = AbortSignal.timeout(5000);
  await verifyPath(appPath, signal);
  await verifyPath(appPath, signal);
  expect(verify).toHaveBeenCalledTimes(2);
});

it("clears a cached grant and rechecks the signature after a bundle change during a probe", async () => {
  rs.stubEnv("HOME", root);
  setComputerUseOptIn(true, { home: root });
  const resource = join(appPath, "Contents", "resource");
  await writeFile(resource, "signed resource");
  let signatureChecks = 0;
  let changeBundle = false;
  let now = 0;
  const cache = createHelperPermissionCache({ now: () => now });
  execFile.mockImplementation(
    (command: string, args: string[], _options: unknown, done: (error: Error | null) => void) => {
      void (async () => {
        if (command === "/usr/bin/codesign") signatureChecks++;
        else if (command === "/usr/bin/open") {
          if (changeBundle) {
            await writeFile(resource, "different resource");
            await verifyProbeBundle(appPath, AbortSignal.timeout(5000));
          }
          await writeFile(
            optionValue(args, "--stdout"),
            '{"accessibility":true,"screenRecording":true}',
          );
        } else throw new Error(`Unexpected command: ${command}`);
      })().then(() => done(null), done);
    },
  );
  try {
    await expect(cache.check(appPath)).resolves.toBe(true);
    changeBundle = true;
    now += 30_000;
    await expect(cache.check(appPath)).resolves.toBeUndefined();
    expect(cache.peek(appPath)?.result).toBeUndefined();
    expect(signatureChecks).toBe(2);
    changeBundle = false;
    await expect(probeHelperPermissions(appPath)).resolves.toBe(true);
    expect(signatureChecks).toBe(3);
  } finally {
    rs.unstubAllEnvs();
  }
});

it("discards permissions and invalidates the signature if the probe path changes targets", async () => {
  rs.stubEnv("HOME", root);
  try {
    setComputerUseOptIn(true, { home: root });
    const link = join(root, "helper-link.app");
    const replacement = join(root, "replacement", "Rome Computer Use.app");
    await mkdir(join(replacement, "Contents/MacOS"), { recursive: true });
    await writeFile(join(replacement, "Contents/MacOS/RomeComputerUse"), "", { mode: 0o700 });
    await symlink(appPath, link);
    execFile.mockImplementation(
      (command: string, args: string[], _options: unknown, done: (error: Error | null) => void) => {
        if (command === "/usr/bin/codesign") return done(null);
        void (async () => {
          expect(command).toBe("/usr/bin/open");
          await unlink(link);
          await symlink(replacement, link);
          await writeFile(
            optionValue(args, "--stdout"),
            '{"accessibility":true,"screenRecording":true}',
          );
        })().then(() => done(null), done);
      },
    );
    await expect(probeHelperPermissions(link)).resolves.toBeUndefined();
    await expect(verifyProbeBundle(appPath, AbortSignal.timeout(5000))).resolves.toBe(appPath);
    const commands = execFile.mock.calls.map(([command]) => command);
    expect(commands).toEqual(["/usr/bin/codesign", "/usr/bin/open", "/usr/bin/codesign"]);
  } finally {
    rs.unstubAllEnvs();
  }
});
