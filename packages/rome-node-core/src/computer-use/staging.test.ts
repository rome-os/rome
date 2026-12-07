import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { launchAgentPlist } from "./launch-agent.js";
import { APP_NAME, HELPER_REQUIREMENT, stagedHelperPath } from "./paths.js";
import { createHelperSetup } from "./setup.js";
import { type RunTool, stageHelper } from "./staging.js";

const lsregister =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const binary = "Contents/MacOS/RomeComputerUse";
const plist = "Contents/Info.plist";
let home: string;
let templatePath: string;
let stagedPath: string;

async function bundle(path: string, build: string, signature = "signed") {
  await fs.mkdir(join(path, "Contents/MacOS"), { recursive: true, mode: 0o700 });
  await fs.mkdir(join(path, "Contents/Resources"), { recursive: true, mode: 0o700 });
  await fs.writeFile(join(path, binary), signature, { mode: 0o700 });
  await fs.writeFile(join(path, "Contents/Resources/icon.icns"), "icon", { mode: 0o600 });
  await fs.writeFile(
    join(path, plist),
    JSON.stringify({ CFBundleVersion: build, CFBundleShortVersionString: `1.${build}` }),
    { mode: 0o600 },
  );
}

async function build(path: string) {
  return JSON.parse(await fs.readFile(join(path, plist), "utf8")).CFBundleVersion;
}

function options() {
  const execFile = rs.fn<RunTool>(async (tool, args) => {
    const path = args.at(-1)!;
    if (tool === "/usr/bin/ditto") {
      expect(args[0]).toBe("--noqtn");
      await fs.cp(args[1], path, { recursive: true });
    } else if (tool === "/usr/bin/xattr") {
      expect(args.slice(0, -1)).toEqual(["-dr", "com.apple.quarantine"]);
    } else if (tool === "/usr/bin/codesign") {
      expect(args.slice(0, -1)).toEqual([
        "--verify",
        "--deep",
        "--strict",
        `-R=${HELPER_REQUIREMENT}`,
      ]);
      if ((await fs.readFile(join(path, binary), "utf8")) !== "signed")
        throw new Error("invalid signature");
    } else if (tool === "/usr/bin/plutil") {
      return { stdout: await fs.readFile(path, "utf8"), stderr: "" };
    } else if (tool !== lsregister && tool !== "/bin/launchctl" && !tool.endsWith(binary)) {
      throw new Error(`unexpected ${tool}`);
    }
    return { stdout: "", stderr: "" };
  });
  return {
    templatePath,
    homeDir: home,
    platform: "darwin" as const,
    execFile,
    log: { warn: rs.fn(), error: rs.fn() },
  };
}

beforeEach(async () => {
  home = await fs.mkdtemp(join(tmpdir(), "rome-cu-stage-"));
  templatePath = join(home, "node_modules/@rome-os/node-core-darwin-arm64/dist/native", APP_NAME);
  stagedPath = stagedHelperPath(home);
  await bundle(templatePath, "5");
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
});

it("stages a first copy without quarantine and makes its icon readable", async () => {
  const install = options();
  await expect(stageHelper(install)).resolves.toEqual({ path: stagedPath, replaced: true });
  expect(await build(stagedPath)).toBe("5");
  // The copy is published under the staged path, so the quarantine flag is dropped from the copy.
  const tools = install.execFile.mock.calls.map(([tool]) => tool);
  expect(tools.indexOf("/usr/bin/xattr")).toBeGreaterThan(tools.indexOf("/usr/bin/ditto"));
  expect(
    install.execFile.mock.calls.find(([tool]) => tool === "/usr/bin/xattr")?.[1].at(-1),
  ).toMatch(new RegExp(`/${APP_NAME}$`));
  expect((await fs.stat(join(stagedPath, "Contents/Resources/icon.icns"))).mode & 0o777).toBe(
    0o644,
  );
  expect((await fs.stat(dirname(stagedPath))).mode & 0o777).toBe(0o755);
});

it("leaves a newer staged copy in place when the template is older", async () => {
  await bundle(stagedPath, "7");
  const install = options();
  await expect(stageHelper(install)).resolves.toEqual({ path: stagedPath, replaced: false });
  expect(await build(stagedPath)).toBe("7");
  expect(install.execFile.mock.calls.some(([tool]) => tool === "/usr/bin/ditto")).toBe(false);
});

it("keeps the same build and replaces an older one", async () => {
  await bundle(stagedPath, "5");
  const same = options();
  await expect(stageHelper(same)).resolves.toMatchObject({ replaced: false });
  await bundle(templatePath, "6");
  await expect(stageHelper(options())).resolves.toMatchObject({ replaced: true });
  expect(await build(stagedPath)).toBe("6");
});

it("replaces a staged copy that fails its signature check, whatever its build", async () => {
  await bundle(stagedPath, "9", "tampered");
  await expect(stageHelper(options())).resolves.toMatchObject({ replaced: true });
  expect(await build(stagedPath)).toBe("5");
});

it("refuses a staged path another user owns or that is not a folder", async () => {
  await fs.mkdir(dirname(stagedPath), { recursive: true });
  await fs.writeFile(stagedPath, "not a bundle");
  await expect(stageHelper(options())).rejects.toThrow("Unsafe helper directory");
});

it("starts the staged copy, not the package's, when both exist", async () => {
  const install = options();
  const installAgent = rs.fn(async () => true);
  const setup = createHelperSetup({ ...install, installAgent });
  expect(setup.available()).toBe(true);
  await expect(setup.ensure()).resolves.toBe(true);
  expect(installAgent).toHaveBeenCalledWith(expect.objectContaining({ restart: true }));
  expect(launchAgentPlist(home)).toContain(`<string>${join(stagedPath, binary)}</string>`);
  expect(launchAgentPlist(home)).not.toContain(templatePath);
  expect(install.execFile).not.toHaveBeenCalledWith(
    join(stagedPath, binary),
    expect.anything(),
    expect.anything(),
  );
  await expect(setup.ensure()).resolves.toBe(true);
  expect(installAgent).toHaveBeenCalledTimes(1);
});

// Every helper that spoke protocol 1 shipped as build 1, and staging keeps a staged copy of the
// same build, so an update would leave such a helper running under the new launch agent.
it("bundles a helper whose build is above every helper that spoke protocol 1", async () => {
  const source = await fs.readFile(new URL("../../native/Info.plist", import.meta.url), "utf8");
  const build = /<key>CFBundleVersion<\/key>\s*<string>(\d+)<\/string>/.exec(source)?.[1];
  expect(Number(build)).toBeGreaterThan(1);
});

// The Rome app and the command line stage into the same folder, each from its own template.
it("ends with the higher build when two installers of different builds run at once", async () => {
  const older = join(home, "older", APP_NAME);
  const newer = join(home, "newer", APP_NAME);
  await bundle(older, "6");
  await bundle(newer, "7");
  await bundle(stagedPath, "5");
  // Without the lock both compare against build 5, build 7 publishes first and build 6 then
  // overwrites it, because copying build 6 takes longer.
  const slowOlder = options();
  const copy = slowOlder.execFile.getMockImplementation()!;
  slowOlder.execFile.mockImplementation(async (tool, args, opts) => {
    if (tool === "/usr/bin/ditto") await new Promise((resolve) => setTimeout(resolve, 150));
    return copy(tool, args, opts);
  });
  const results = await Promise.all([
    stageHelper({ ...slowOlder, templatePath: older }),
    stageHelper({ ...options(), templatePath: newer }),
  ]);
  expect(await build(stagedPath)).toBe("7");
  expect(results.filter((result) => result.replaced).length).toBeGreaterThanOrEqual(1);
  await expect(fs.readdir(dirname(stagedPath))).resolves.not.toContain(".staging.lock");
});

it("takes over a staging lock its owner left behind", async () => {
  const lock = join(dirname(stagedPath), ".staging.lock");
  await fs.mkdir(lock, { recursive: true, mode: 0o700 });
  // A process ID above the macOS maximum never runs.
  await fs.writeFile(join(lock, "owner"), "99999999:0:gone");
  await expect(stageHelper(options())).resolves.toMatchObject({ replaced: true });
  expect(await build(stagedPath)).toBe("5");

  await fs.mkdir(lock, { mode: 0o700 });
  const old = new Date(Date.now() - 60_000);
  await fs.utimes(lock, old, old);
  await bundle(templatePath, "6");
  await expect(stageHelper({ ...options(), staleLockMs: 30_000 })).resolves.toMatchObject({
    replaced: true,
  });
  expect(await build(stagedPath)).toBe("6");
  await expect(fs.readdir(dirname(stagedPath))).resolves.not.toContain(".staging.lock");
});
