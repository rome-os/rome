import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import * as childProcess from "node:child_process" with { rstest: "importActual" };
import { existsSync } from "node:fs";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { AuditStore } from "../audit.js";
import { createExecutor, type HostAudit } from "../executor.js";
import { decodeMeta, encodeMeta, FRAME_TYPE, type Frame } from "../frame.js";
import type { OutboundEnvelope } from "../protocol.js";
import type { ComputerUseBridge } from "./bridge.js";
import * as bridge from "./bridge.js" with { rstest: "importActual" };
import { discoverHelper } from "./discovery.js";
import * as discovery from "./discovery.js" with { rstest: "importActual" };
import { ComputerUseHost, type EnsureComputerUseHelper } from "./host.js";
import { createHelperPermissionCache } from "./launch.js";
import {
  authorizationPayload,
  type AuthorizationChallenge,
  ComputerUseError,
  PNG_LIMIT,
  type Results,
} from "./protocol.js";

import * as optIn from "./opt-in.js" with { rstest: "importActual" };

const mock = rs.hoisted(() => ({
  codesign: rs.fn(),
  launch: rs.fn(),
  discover: rs.fn(),
  installed: rs.fn(),
  path: "",
}));
rs.mock("node:child_process", () => ({ ...childProcess, execFile: mock.codesign }));
rs.mock("./opt-in.js", () => ({
  ...optIn,
  migrateComputerUseOptIn: (hasExistingGrant: () => boolean) =>
    optIn.migrateComputerUseOptIn(hasExistingGrant, { path: mock.path }),
  readComputerUseOptIn: () => optIn.readComputerUseOptIn({ path: mock.path }),
  isComputerUseOptedIn: () => optIn.isComputerUseOptedIn({ path: mock.path }),
  setComputerUseOptIn: (value: boolean, options: { source: optIn.ComputerUseOptInSource }) =>
    optIn.setComputerUseOptIn(value, { ...options, path: mock.path }),
}));
rs.mock("./bridge.js", () => ({ ComputerUseBridge: { launch: mock.launch } }));
rs.mock("./discovery.js", () => ({
  ...discovery,
  discoverHelper: mock.discover,
  findInstalledHelper: mock.installed,
}));

const peer = randomUUID();
const other = randomUUID();
const actionId = randomUUID();
const nativeId = randomUUID();
const png = Buffer.from("private-screenshot-bytes");
const shellToken = `romedev_${"t".repeat(43)}`;
const text = "private-input-text";
const title = "private-window-title";
const tree = {
  ref: "ax-ref",
  title: "private-ax-text",
  role: "AXWindow",
  actions: [],
  children: [],
};
const window = {
  window: 1,
  title,
  appName: "App",
  bundleName: "App",
  bundleId: "app.example",
  bounds: [0, 0, 2, 2],
} as const;
const canceled = { stop: "cancel_requested", reason: "session_stopped" } as const;
const confirmed = { ...canceled, stop: "stop_confirmed" } as const;
const cleanups: (() => unknown)[] = [];

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), "rome-cu-opt-in-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  mock.path = optIn.optInStatePath(root);
  mock.installed.mockReset();
  mock.installed.mockImplementation(
    ({ bundledAppPath } = {}) => bundledAppPath ?? "/fake/Rome Computer Use.app",
  );
  mock.discover.mockReset();
  mock.discover.mockResolvedValue("/fake/Rome Computer Use.app");
  mock.launch.mockReset();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fakeHelper(authorization: ComputerUseBridge["authorization"] = "session") {
  type Disconnect = Parameters<ComputerUseBridge["onDisconnect"]>[0];
  let disconnect: Disconnect | undefined;
  const helper = {
    authorization,
    instanceId: randomUUID(),
    helperPid: process.pid,
    closed: false,
    onCancelRequested: rs.fn<ComputerUseBridge["onCancelRequested"]>(),
    onDisconnect: (listener: Disconnect) => {
      disconnect = listener;
      return () => {
        disconnect = undefined;
      };
    },
    close: rs.fn((reason = new ComputerUseError("connection_closed")) => {
      if (helper.closed) return;
      helper.closed = true;
      disconnect?.(reason);
    }),
    initialAccess: { status: "authorized", revision: 1 } as Results["access_status"],
    accessStatus: rs.fn(
      (_afterRevision?: number): Promise<Results["access_status"]> => new Promise(() => {}),
    ),
    openPermissionGuide: rs.fn(
      async (): Promise<Results["open_permission_guide"]> => ({
        status: "authorized",
        revision: 1,
      }),
    ),
    windows: rs.fn(async () => ({ windows: [{ ...window, bounds: [...window.bounds] }] })),
    bind: rs.fn(async (id: number) => ({
      binding: nativeId,
      window: { ...window, window: id, bounds: [...window.bounds] },
    })),
    unbind: rs.fn(async (): Promise<Results["unbind"]> => ({ binding: nativeId, released: true })),
    observe: rs.fn(async (_id: string, options?: { screenshot?: boolean }) => ({
      binding: nativeId,
      tree,
      truncated: false,
      refTTLms: 15_000,
      ...(options?.screenshot
        ? {
            screenshot: {
              mimeType: "image/png" as const,
              bytes: png.length,
              width: 2,
              height: 2,
              png,
            },
          }
        : {}),
    })),
    act: rs.fn(async (): Promise<Results["act"]> => ({ binding: nativeId, dispatched: true })),
    cancel: rs.fn(async (): Promise<Results["cancel"]> => canceled),
    status: rs.fn(
      async (): Promise<Results["status"]> => ({ instance: helper.instanceId, ...confirmed }),
    ),
  };
  return helper;
}

const noAudit: HostAudit = {
  start: async () => 1,
  end() {},
  host() {},
  status: async () => ({ state: "ok" }),
  hint: "",
};
const error = (code: string) => ({ ok: false, error: { code } });

function executor(
  audit: HostAudit = noAudit,
  computerUseHelperPath?: string,
  helperOptions?: Parameters<typeof createExecutor>[6],
) {
  const replies = new Map<string, OutboundEnvelope>();
  const frames = new Map<string, Frame>();
  const exec = createExecutor(
    "Test host",
    audit,
    (reply) => {
      replies.set(reply.id, reply);
      return true;
    },
    [shellToken],
    (frame) => {
      frames.set(frame.id, frame);
      return true;
    },
    computerUseHelperPath,
    helperOptions,
  );
  cleanups.push(exec.disconnect);
  const json = async (action: string, args: unknown = {}, from = peer) => {
    const id = randomUUID();
    await exec.receive({ id, from, payload: { type: "request", action, args } });
    return replies.get(id)?.payload as
      | {
          result: {
            binding: string;
            status: string;
            requestId: string;
            revision: number;
            requestToken: string;
            grantToken?: string;
            expiresAt?: number;
          };
          ok: boolean;
        }
      | undefined;
  };
  const binary = async (action: string, args: unknown, body = new Uint8Array()) => {
    const id = randomUUID();
    await exec.receiveFrame({
      type: FRAME_TYPE.request,
      id,
      peer,
      meta: encodeMeta({ type: "request", action, args }),
      body,
    });
    const frame = frames.get(id)!;
    return { response: decodeMeta(frame.meta), body: Buffer.from(frame.body) };
  };
  const authorize = async (from = peer) => {
    await json("computer.request_access", {}, from);
    await expect
      .poll(async () => (await json("computer.status", {}, from))?.result.status)
      .toBe("authorized");
  };
  const bind = async (from = peer, windowId = 1) => {
    await authorize(from);
    return (await json("computer.bind", { window: windowId }, from))!.result.binding;
  };
  return { exec, json, binary, bind, authorize };
}

async function runHost(
  host: ComputerUseHost,
  action: string,
  args: unknown = {},
  from: string = peer,
) {
  const operation = host.prepare(action, from, args)!;
  try {
    return (await operation.run()).response;
  } finally {
    operation.release();
  }
}

async function authorizeHost(host: ComputerUseHost, from: string = peer) {
  await runHost(host, "computer.request_access", {}, from);
  await expect
    .poll(() => runHost(host, "computer.status", {}, from), { interval: 1 })
    .toMatchObject({ result: { status: "authorized" } });
}

function pendingReply<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const pendingAccess = pendingReply<Results["access_status"]>;

function input(binding: string) {
  return { binding, actionId, action: "type_text", text };
}

it("passes the current locale to each new native consent session", async () => {
  mock.launch.mockImplementation(async () => fakeHelper());
  let locale = "en";
  const computerUseLocale = rs.fn(() => locale);
  const f = executor(noAudit, undefined, { computerUseLocale });
  expect(computerUseLocale).not.toHaveBeenCalled();
  locale = "ja";
  await f.authorize();
  expect(mock.launch).toHaveBeenNthCalledWith(1, expect.objectContaining({ locale: "ja" }));
  locale = "zh-Hant";
  await f.authorize(other);
  expect(mock.launch).toHaveBeenNthCalledWith(2, expect.objectContaining({ locale: "zh-Hant" }));
});

it("discovers paths without signature verification and stops at an invalid explicit choice", async () => {
  const root = await mkdtemp(join(tmpdir(), "rome-cu-discovery-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "Rome Computer Use.app");
  const preferred = join(root, "preferred", "Rome Computer Use.app");
  await mkdir(app);
  await mkdir(preferred, { recursive: true });
  const env = {
    platform: "darwin" as const,
    applications: [join(root, "preferred"), root],
    envPath: app,
    bundledAppPath: preferred,
    stagedAppPath: null,
  };
  await expect(discovery.discoverHelper({ ...env, platform: "linux" })).rejects.toMatchObject({
    code: "computer_use_unsupported_platform",
  });
  await expect(discovery.discoverHelper({ ...env, envPath: "./helper" })).rejects.toMatchObject({
    code: "invalid_helper_bundle",
  });
  await expect(
    discovery.discoverHelper({ ...env, envPath: join(root, "missing") }),
  ).rejects.toMatchObject({
    code: "computer_use_helper_missing",
  });
  await expect(discovery.discoverHelper(env)).resolves.toBe(app);
  await expect(discovery.discoverHelper({ ...env, envPath: undefined })).resolves.toBe(preferred);
});

it("prefers the override, caller, platform package, staged helper, then Applications", async () => {
  const home = await mkdtemp(join(tmpdir(), "rome-cu-discovery-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const app = "Rome Computer Use.app";
  const stagedAppPath = discovery.stagedHelperPath(home);
  expect(stagedAppPath).toBe(join(home, ".rome-computer-use", app));
  const paths = ["env", "bundled", "platform", "Applications"].map((dir) => join(home, dir, app));
  const [envPath, bundledAppPath, platformPath, application] = paths;
  for (const path of [...paths, stagedAppPath]) await mkdir(path, { recursive: true });
  const stagedBinary = join(stagedAppPath, "Contents", "MacOS", "RomeComputerUse");
  await mkdir(join(stagedAppPath, "Contents", "MacOS"), { recursive: true });
  await writeFile(stagedBinary, "binary");
  await chmod(stagedBinary, 0o755);
  await writeFile(join(stagedAppPath, "Contents", "Info.plist"), "plist");
  const options = {
    platform: "darwin" as const,
    stagedAppPath,
    platformApp: () => platformPath,
    applications: [join(home, "Applications")],
  };
  await expect(discovery.discoverHelper({ ...options, envPath, bundledAppPath })).resolves.toBe(
    envPath,
  );
  await expect(discovery.discoverHelper({ ...options, bundledAppPath })).resolves.toBe(
    bundledAppPath,
  );
  await expect(discovery.discoverHelper(options)).resolves.toBe(platformPath);
  await rm(platformPath, { recursive: true });
  await expect(discovery.discoverHelper(options)).resolves.toBe(stagedAppPath);
  await expect(discovery.discoverHelper({ ...options, stagedAppPath: null })).resolves.toBe(
    application,
  );
  await rm(stagedBinary);
  await expect(discovery.discoverHelper(options)).resolves.toBe(application);
  await rm(stagedAppPath, { recursive: true });
  await expect(discovery.discoverHelper(options)).resolves.toBe(application);
  const pinned = { ...options, bundledAppPath: stagedAppPath, strictBundledAppPath: true };
  await expect(discovery.discoverHelper(pinned)).rejects.toMatchObject({
    code: "computer_use_helper_missing",
  });
  await symlink(application, stagedAppPath, "junction");
  await expect(discovery.discoverHelper(pinned)).rejects.toMatchObject({
    code: "computer_use_helper_missing",
  });
  await expect(discovery.discoverHelper(options)).resolves.toBe(application);
  await rm(stagedAppPath);
  await mkdir(stagedAppPath);
  await expect(discovery.discoverHelper(pinned)).rejects.toMatchObject({
    code: "computer_use_helper_missing",
  });
});

it("passes the host's bundled app to discovery", async () => {
  const bundledAppPath = "/resources/native/Rome Computer Use.app";
  await executor(noAudit, bundledAppPath).json("computer.request_access");
  expect(mock.discover).toHaveBeenCalledWith({ bundledAppPath });
});

it.each(["probe", "launch"])("repairs a deleted helper once before a %s", async (operation) => {
  const root = await mkdtemp(join(tmpdir(), "rome-cu-repair-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bundledAppPath = discovery.stagedHelperPath(root);
  await mkdir(bundledAppPath, { recursive: true });
  const discover = rs.fn(async () => {
    if (!(await stat(bundledAppPath).catch(() => undefined))?.isDirectory())
      throw new ComputerUseError("computer_use_helper_missing");
    return bundledAppPath;
  });
  const ensureHelper = rs.fn(async () => {
    await mkdir(bundledAppPath, { recursive: true });
    return true;
  });
  const probePermissions = rs.fn(async () => true);
  mock.launch.mockResolvedValue(fakeHelper());
  const host = new ComputerUseHost({
    bundledAppPath,
    strictBundledAppPath: true,
    helperAvailable: () => true,
    discover,
    ensureHelper,
    probePermissions,
  });
  cleanups.push(() => host.disconnect());
  optIn.setComputerUseOptIn(true, { path: mock.path });
  await expect.poll(async () => (await host.info(peer)).capability.state).toBe("on");
  expect(ensureHelper).toHaveBeenCalledTimes(1);
  ensureHelper.mockImplementationOnce(async () => {
    await rm(bundledAppPath, { recursive: true, force: true });
    return true;
  });
  if (operation === "probe") {
    await rm(bundledAppPath, { recursive: true });
    mock.installed.mockImplementation(() =>
      existsSync(bundledAppPath) ? bundledAppPath : undefined,
    );
    await Promise.all([host.info(peer), host.info(other)]);
    await expect.poll(async () => (await host.info(peer)).capability.state).toBe("on");
    expect(probePermissions).toHaveBeenCalledTimes(2);
  } else {
    const request = host.prepare("computer.request_access", peer, {})!;
    expect((await request.run()).response.ok).toBe(true);
    request.release();
    expect(mock.launch).toHaveBeenCalledWith(expect.objectContaining({ appPath: bundledAppPath }));
  }
  expect(ensureHelper).toHaveBeenCalledTimes(3);
  expect(ensureHelper).toHaveBeenLastCalledWith({ force: true });
  expect(discover).toHaveBeenCalledTimes(3);
  expect(discover).toHaveBeenLastCalledWith({ bundledAppPath, strictBundledAppPath: true });
});

it.each([
  "probe",
  "request_access",
])("repairs a damaged signed resource during %s", async (operation) => {
  const root = await mkdtemp(join(tmpdir(), "rome-cu-signature-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const app = discovery.stagedHelperPath(root);
  const contents = join(app, "Contents");
  const resource = join(contents, "_CodeSignature", "CodeResources");
  await mkdir(join(contents, "_CodeSignature"), { recursive: true });
  await mkdir(join(contents, "MacOS"));
  await writeFile(join(contents, "MacOS", "RomeComputerUse"), "binary");
  await chmod(join(contents, "MacOS", "RomeComputerUse"), 0o700);
  await writeFile(join(contents, "Info.plist"), "plist");
  await writeFile(resource, "signed");
  const ensureHelper = rs.fn<EnsureComputerUseHelper>(async (options) => {
    if (options?.force) await writeFile(resource, "signed");
    return true;
  });
  const probePermissions = rs.fn(async () => true);
  mock.codesign.mockReset();
  mock.codesign.mockImplementation(
    (_command: string, _args: string[], _options: unknown, done: (error: Error | null) => void) => {
      void readFile(resource, "utf8").then(
        (value) => done(value === "signed" ? null : new Error("signature mismatch")),
        done,
      );
    },
  );
  mock.discover.mockImplementation((options) =>
    discovery.discoverHelper({ ...options, platform: "darwin" }),
  );
  let now = 0;
  const permissionCache = createHelperPermissionCache({ probe: probePermissions, now: () => now });
  const host = new ComputerUseHost({
    bundledAppPath: app,
    strictBundledAppPath: true,
    ensureHelper,
    permissionCache,
    now: () => now,
  });
  mock.launch.mockResolvedValue(fakeHelper());
  cleanups.push(() => host.disconnect());
  if (operation === "probe") {
    optIn.setComputerUseOptIn(true, { path: mock.path });
    await host.info(peer);
    await expect.poll(() => permissionCache.peek(app)?.result).toBe(true);
    permissionCache.invalidate(app);
    await host.info(peer);
    await expect.poll(() => probePermissions.mock.calls.length).toBe(2);
    expect(mock.codesign).toHaveBeenCalledTimes(1);
    now += 30_001;
    await writeFile(resource, "damaged");
    await host.info(peer);
    await expect.poll(() => probePermissions.mock.calls.length).toBe(3);
    expect(mock.codesign).toHaveBeenCalledTimes(3);
    expect(ensureHelper.mock.calls).toEqual([[], [], [], [{ force: true }]]);
    expect(mock.launch).not.toHaveBeenCalled();
  } else {
    await writeFile(resource, "damaged");
    await authorizeHost(host);
    expect(ensureHelper.mock.calls).toEqual([[], [{ force: true }]]);
    expect(mock.launch).toHaveBeenCalledWith(expect.objectContaining({ appPath: app }));
  }
  expect(await readFile(resource, "utf8")).toBe("signed");
});

it.each([
  "computer_use_helper_missing",
  "invalid_helper_bundle",
] as const)("bounds repair attempts after %s", async (code) => {
  const discover = rs.fn().mockRejectedValue(new ComputerUseError(code));
  const ensureHelper = rs.fn(async () => true);
  const host = new ComputerUseHost({ discover, ensureHelper });
  const request = host.prepare("computer.request_access", peer, {})!;
  expect((await request.run()).response).toMatchObject(error(code));
  request.release();
  expect(ensureHelper).toHaveBeenCalledTimes(code === "computer_use_helper_missing" ? 2 : 1);
  expect(discover).toHaveBeenCalledTimes(code === "computer_use_helper_missing" ? 2 : 1);
});

it("refuses an unready helper even on a live bridge and probes again after recovery", async () => {
  const ensureHelper = rs.fn(async () => true);
  const probePermissions = rs.fn(async () => true);
  const bridge = fakeHelper();
  mock.launch.mockResolvedValue(bridge);
  const host = new ComputerUseHost({ ensureHelper, probePermissions });
  cleanups.push(() => host.disconnect());
  const call = async (action: string, targetPeer = peer) => {
    const request = host.prepare(action, targetPeer, {})!;
    try {
      return (await request.run()).response;
    } finally {
      request.release();
    }
  };
  const windows = () => call("computer.windows");
  expect((await call("computer.request_access")).ok).toBe(true);
  for (let i = 0; i < 20; i++) {
    const status = await call("computer.status");
    if (status.ok && (status.result as { status?: string }).status === "authorized") break;
    await delay(1);
  }
  expect((await windows()).ok).toBe(true);
  expect((await host.info(peer)).capability.state).toBe("on");
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(1);
  ensureHelper.mockResolvedValue(false);
  mock.installed.mockReturnValue(undefined);
  ensureHelper.mockClear();
  mock.discover.mockClear();
  const [info, response] = await Promise.all([host.info(peer), windows()]);
  expect(info.capability.state).toBe("off");
  expect(response).toMatchObject(error("computer_use_helper_missing"));
  expect(ensureHelper).toHaveBeenCalledTimes(1);
  expect(mock.discover).not.toHaveBeenCalled();
  expect(bridge.windows).toHaveBeenCalledTimes(1);
  expect(await call("computer.request_access", other)).toMatchObject(
    error("computer_use_helper_missing"),
  );
  expect(mock.launch).toHaveBeenCalledTimes(1);
  ensureHelper.mockResolvedValue(true);
  mock.installed.mockReturnValue("/fake/Rome Computer Use.app");
  expect(await call("computer.request_access", other)).toMatchObject({ ok: true });
  await expect.poll(async () => (await host.info(peer)).capability.state).toBe("on");
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(2);
  expect((await windows()).ok).toBe(true);
  expect(bridge.windows).toHaveBeenCalledTimes(2);
});

it.each([
  "computer_use_unsupported_platform",
  "computer_use_helper_missing",
  "invalid_helper_bundle",
] as const)("advertises off for %s and requires consent without launching", async (code) => {
  mock.discover.mockRejectedValue(new ComputerUseError(code));
  mock.installed.mockImplementation(() => {
    throw new ComputerUseError(code);
  });
  const f = executor();
  const info = await f.json("system.info");
  expect(info).toMatchObject({
    result: {
      actions: ["system.info", "exec", "fs.list", "fs.mkdir"],
      capabilities: [
        {
          id: "computer_use",
          prefix: "computer",
          state: "off",
          personal: true,
          actions: expect.arrayContaining(["computer.observe"]),
        },
      ],
    },
  });
  expect(info?.result).not.toHaveProperty("computerUse");
  expect(info?.result).not.toHaveProperty("computerUseStatus");
  expect(info?.result).not.toHaveProperty("usage");
  mock.discover.mockClear();
  expect(await f.json("computer.windows")).toMatchObject(error("consent_required"));
  expect((await f.binary("computer.bind", { window: 1 })).response).toMatchObject(
    error("consent_required"),
  );
  expect(mock.discover).not.toHaveBeenCalled();
  expect(await f.json("computer.request_access")).toMatchObject(error(code));
  expect(await f.json("computer.status")).toMatchObject({ result: { status: "idle" } });
  expect(await f.json("computer.cancel")).toMatchObject({ result: confirmed });
  expect(await f.json("computer.windows")).toMatchObject(error("consent_required"));
  expect(mock.launch).not.toHaveBeenCalled();
});

it("refuses helper launch while the host cannot record the request", async () => {
  const f = executor({ ...noAudit, start: async () => null });
  expect(await f.json("computer.status")).toMatchObject({ result: { status: "idle" } });
  expect(await f.json("computer.bind", { window: 1 })).toMatchObject(error("audit_unavailable"));
  expect(await f.json("computer.request_access")).toMatchObject(error("audit_unavailable"));
  expect(mock.launch).not.toHaveBeenCalled();
  expect(await f.json("computer.cancel")).toMatchObject({ result: confirmed });
  expect(await f.json("computer.bind", { window: 1 })).toMatchObject(error("audit_unavailable"));
});

it("shares and caches permission probes by helper path until the TTL expires", async () => {
  let now = 0;
  const probePermissions = rs.fn(async () => true);
  const host = new ComputerUseHost({ probePermissions, now: () => now });
  const info = () => host.info(peer).then(({ capability }) => capability.state);
  optIn.setComputerUseOptIn(true, { path: mock.path });
  expect(probePermissions).not.toHaveBeenCalled();
  expect(await Promise.all([info(), info()])).toEqual(["on", "on"]);
  now = 29_999;
  expect(await info()).toBe("on");
  expect(probePermissions).toHaveBeenCalledTimes(1);
  mock.discover.mockResolvedValueOnce("/other/Rome Computer Use.app");
  mock.installed.mockReturnValue("/other/Rome Computer Use.app");
  probePermissions.mockResolvedValueOnce(false);
  expect(await info()).toBe("needs_permission");
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(2);
  now = 59_999;
  probePermissions.mockResolvedValueOnce(false);
  expect(await info()).toBe("needs_permission");
  expect(await info()).toBe("needs_permission");
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(3);
  expect(mock.launch).not.toHaveBeenCalled();
});

it("shares a permission probe with an external consumer and invalidates it on helper start", async () => {
  const appPath = "/fake/Rome Computer Use.app";
  let resolveProbe!: (value: boolean) => void;
  const pending = new Promise<boolean>((resolve) => {
    resolveProbe = resolve;
  });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const probe = rs
    .fn(async (): Promise<boolean | undefined> => false)
    .mockImplementationOnce(() => {
      markStarted();
      return pending;
    });
  const permissionCache = createHelperPermissionCache({ probe });
  const host = new ComputerUseHost({ permissionCache, coldProbeWaitMs: 10 });
  cleanups.push(() => host.disconnect());
  mock.launch.mockResolvedValue(fakeHelper());

  optIn.setComputerUseOptIn(true, { path: mock.path });
  expect((await host.info(peer)).capability.state).toBe("needs_permission");
  await started;
  const checking = permissionCache.check(appPath);
  resolveProbe(true);
  await expect(checking).resolves.toBe(true);
  expect((await host.info(peer)).capability.state).toBe("on");
  expect(probe).toHaveBeenCalledExactlyOnceWith(appPath);

  await authorizeHost(host);
  expect(permissionCache.peek(appPath)).toBeUndefined();
  await expect(permissionCache.check(appPath)).resolves.toBe(false);
  expect((await host.info(peer)).capability.state).toBe("needs_permission");
  expect(probe).toHaveBeenCalledTimes(2);

  permissionCache.invalidate(appPath);
  probe.mockResolvedValueOnce(undefined);
  expect((await host.info(peer)).capability.state).toBe("on");
  await settle();
  expect(permissionCache.peek(appPath)?.result).toBeUndefined();
  expect(probe).toHaveBeenCalledTimes(3);
});

it("refreshes permissions before a session and across helper restarts", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const probePermissions = rs.fn(async () => true);
  const host = new ComputerUseHost({ probePermissions });
  cleanups.push(() => host.disconnect());

  const info = () => host.info(peer).then(({ capability }) => capability.state);
  optIn.setComputerUseOptIn(true, { path: mock.path });
  expect(await Promise.all([info(), info()])).toEqual(["on", "on"]);
  expect(probePermissions).toHaveBeenCalledTimes(1);
  expect(mock.launch).not.toHaveBeenCalled();

  await authorizeHost(host);
  const list = host.prepare("computer.windows", peer, {})!;
  expect((await list.run()).response).toMatchObject({ ok: true });
  list.release();
  probePermissions.mockResolvedValueOnce(false);
  expect(await info()).toBe("needs_permission");
  helper.close();
  expect(await info()).toBe("on");
  expect(mock.launch).toHaveBeenCalledTimes(1);

  const cancel = host.prepare("computer.cancel", peer, {})!;
  await cancel.run();
  cancel.release();
  expect(await info()).toBe("off");
  expect(probePermissions).toHaveBeenCalledTimes(3);
  mock.installed.mockReturnValue(undefined);
  mock.discover.mockRejectedValueOnce(new ComputerUseError("computer_use_helper_missing"));
  expect((await host.info(other)).capability.state).toBe("off");
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(3);
});

it("does not reuse a probe that was in flight when the helper started", async () => {
  let finishProbe!: (permitted: boolean) => void;
  let markStarted!: () => void;
  const pending = new Promise<boolean>((resolve) => {
    finishProbe = resolve;
  });
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const probePermissions = rs
    .fn(async () => true)
    .mockImplementationOnce(() => {
      markStarted();
      return pending;
    });
  const host = new ComputerUseHost({ probePermissions, coldProbeWaitMs: 10 });
  cleanups.push(() => host.disconnect());
  mock.launch.mockResolvedValue(fakeHelper());

  optIn.setComputerUseOptIn(true, { path: mock.path });
  expect((await host.info(peer)).capability.state).toBe("needs_permission");
  await started;
  await authorizeHost(host);
  const list = host.prepare("computer.windows", peer, {})!;
  expect((await list.run()).response).toMatchObject({ ok: true });
  list.release();
  finishProbe(false);
  await settle();
  expect((await host.info(peer)).capability.state).toBe("on");
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(2);
});

it.each([
  "accessibility_permission_required",
  "screen_recording_permission_required",
] as const)("invalidates permissions when the helper reports %s", async (code) => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const probePermissions = rs.fn(async () => true);
  const host = new ComputerUseHost({ probePermissions });
  cleanups.push(() => host.disconnect());
  await authorizeHost(host);
  const list = async () => {
    const op = host.prepare("computer.windows", peer, {})!;
    const result = await op.run();
    op.release();
    return result.response;
  };
  expect(await list()).toMatchObject({ ok: true });
  expect((await host.info(peer)).capability.state).toBe("on");
  await settle();
  helper.windows.mockRejectedValueOnce(new ComputerUseError(code));
  expect(await list()).toMatchObject(error(code));
  probePermissions.mockResolvedValueOnce(false);
  await host.info(peer);
  await settle();
  expect((await host.info(peer)).capability.state).toBe("needs_permission");
  expect(probePermissions).toHaveBeenCalledTimes(2);
});

it("keeps a peer off after a confirmed local emergency stop", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const binding = await f.bind();
  helper.close(new ComputerUseError("session_stopped"));
  expect(await f.json("system.info")).toMatchObject({
    result: { capabilities: [{ state: "off" }] },
  });
  expect(await f.json("computer.cancel")).toMatchObject({ result: confirmed });
  expect(await f.json("computer.act", input(binding))).toMatchObject(error("session_stopped"));
  expect(await f.json("computer.bind", { window: 1 })).toMatchObject(error("consent_required"));
  expect(mock.launch).toHaveBeenCalledTimes(1);
});

it("revokes status during an unfinished input and holds its window until native cleanup confirms", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValueOnce(helper).mockResolvedValueOnce(fakeHelper());
  let finish!: (result: Results["act"]) => void;
  helper.act.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const f = executor();
  const binding = await f.bind();
  const { requestId } = (await f.json("computer.status"))!.result;
  await f.authorize(other);
  const inputReply = f.json("computer.act", input(binding));
  await expect.poll(() => helper.act.mock.calls.length).toBe(1);
  helper.onCancelRequested.mock.calls[0][0]();
  expect(await f.json("computer.status", { requestId })).toMatchObject({
    result: { status: "cancelled" },
  });
  expect(await f.json("computer.cancel")).toMatchObject({ result: canceled });
  expect(await f.json("computer.bind", { window: 1 }, other)).toMatchObject(
    error("window_already_bound"),
  );
  finish({ binding: nativeId, dispatched: true });
  expect(await inputReply).toMatchObject(error("session_stopped"));
  helper.close(new ComputerUseError("session_stopped"));
  expect(await f.json("computer.cancel")).toMatchObject({ result: confirmed });
  expect(await f.json("computer.bind", { window: 1 }, other)).toMatchObject({ ok: true });
});

it("offers focus and Accessibility alternatives when keyboard dispatch is unavailable", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  helper.act.mockRejectedValueOnce(new ComputerUseError("window_focus_unavailable"));
  const f = executor();
  const binding = await f.bind();
  expect(await f.json("computer.act", input(binding))).toMatchObject({
    ok: false,
    error: {
      code: "window_focus_unavailable",
      message: expect.stringMatching(/Focus that window.*set_value or press/),
    },
  });
});

it("routes JSON and PNG by peer and writes only metadata to the host audit", async () => {
  const root = await mkdtemp(join(tmpdir(), "rome-cu-audit-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const audit = await AuditStore.open({ path: join(root, "audit.db"), entry: "cli", hint: "" });
  cleanups.push(() => audit.close());
  const helper = fakeHelper();
  const otherHelper = fakeHelper();
  mock.launch.mockResolvedValueOnce(helper).mockResolvedValueOnce(otherHelper);
  const f = executor(audit);
  const info = await f.json("system.info");
  expect(info).toMatchObject({
    result: {
      actions: expect.arrayContaining([
        "computer.request_access",
        "computer.status",
        "computer.windows",
        "computer.bind",
        "computer.unbind",
        "computer.observe",
        "computer.act",
        "computer.cancel",
      ]),
      usage: {
        "computer.windows": expect.stringContaining("{application?}"),
        "computer.bind": expect.stringContaining("{window}"),
        "computer.unbind": expect.stringContaining("{binding}"),
        "computer.observe": expect.stringMatching(
          /\{binding, element\?, screenshot\?\}.*screenshot: true requires a binary request frame and returns raw PNG bytes in the response body/,
        ),
        "computer.cancel": expect.stringContaining("No arguments"),
      },
      capabilities: [
        {
          id: "computer_use",
          prefix: "computer",
          title: "Window Control",
          state: "not_set_up",
          optedIn: false,
          personal: true,
          controllerAuthVersions: [1],
          actions: expect.arrayContaining(["computer.windows", "computer.observe"]),
        },
      ],
    },
  });
  for (const fields of [
    "{binding, actionId, action, ...}. Use a new UUID actionId per intended action.",
    "{element, action: press|increment|decrement}",
    "{element, action: set_value, value}",
    "click {x, y, button?, clickCount?}",
    "move {x, y}",
    "drag {x, y, toX, toY, button?, steps?}",
    "scroll {x, y, deltaX, deltaY}",
    "key_press {key}",
    "type_text {text}",
    "except type_text accepts an optional modifiers array",
    "On window_occluded, follow error.message. When present, error.details.occluder identifies the window in the way.",
  ]) {
    expect(info).toMatchObject({
      result: { usage: { "computer.act": expect.stringContaining(fields) } },
    });
  }
  expect(mock.launch).not.toHaveBeenCalled();
  await f.authorize();
  expect(await f.json("computer.windows", { application: shellToken })).toMatchObject({
    result: { windows: [{ title }] },
  });
  const binding = await f.bind();
  expect(await f.json("system.info")).toMatchObject({
    result: { capabilities: [{ state: "on" }] },
  });
  expect(binding).not.toBe(nativeId);
  await f.authorize(other);
  expect(await f.json("computer.bind", { window: 1 }, other)).toMatchObject(
    error("window_already_bound"),
  );
  const otherBinding = await f.bind(other, 2);
  expect(otherBinding).not.toBe(binding);
  expect(await f.json("computer.act", input(binding), other)).toMatchObject(
    error("binding_not_found"),
  );
  expect(await f.json("computer.unbind", { binding }, other)).toMatchObject(
    error("binding_not_found"),
  );
  expect(await f.json("computer.cancel", {}, other)).toMatchObject({ result: canceled });
  expect(otherHelper.cancel).toHaveBeenCalledTimes(1);
  expect(helper.cancel).not.toHaveBeenCalled();
  expect(await f.json("computer.observe", { binding })).toMatchObject({
    result: { binding, tree },
  });
  expect(await f.json("computer.observe", { binding, screenshot: true })).toMatchObject(
    error("screenshot_requires_binary"),
  );
  const screenshot = await f.binary("computer.observe", { binding, screenshot: true });
  expect(screenshot.response).toMatchObject({
    result: { binding, screenshot: { mimeType: "image/png", bytes: png.length } },
  });
  expect(screenshot.body).toEqual(png);
  expect(
    (await f.binary("computer.act", input(binding), Buffer.from(text))).response,
  ).toMatchObject(error("invalid_request"));
  helper.act.mockImplementationOnce(async () => {
    expect(
      audit.list({ action: "computer.act" }).some((item) => item.record.actionId === actionId),
    ).toBe(true);
    return { binding: nativeId, dispatched: true };
  });
  expect(await f.json("computer.act", input(binding))).toMatchObject({
    result: { binding, actionId, dispatched: true },
  });
  await f.binary("computer.act", input(binding));
  expect(helper.act).toHaveBeenCalledTimes(1);
  expect(await f.json("computer.unbind", { binding })).toMatchObject({
    result: { binding, released: true },
  });
  expect(await f.json("computer.act", input(binding))).toMatchObject(error("binding_not_found"));
  const auditJson = JSON.stringify(audit.list({ limit: 100 }));
  for (const secret of [text, shellToken, title, tree.title, png.toString(), '"content"', '"args"'])
    expect(auditJson).not.toContain(secret);
  expect(auditJson).toContain(actionId);
  expect(auditJson).toContain("durationMs");
  expect(auditJson).toContain('"operation":"type_text"');
});

it("discards oversized screenshots and keeps uncertain input outcomes without replay", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const binding = await f.bind();
  const oversize = Buffer.alloc(PNG_LIMIT + 1);
  helper.observe.mockResolvedValueOnce({
    binding: nativeId,
    tree,
    truncated: false,
    refTTLms: 1,
    screenshot: {
      mimeType: "image/png",
      bytes: oversize.length,
      width: 2,
      height: 2,
      png: oversize,
    },
  });
  expect(await f.binary("computer.observe", { binding, screenshot: true })).toMatchObject({
    response: error("output_too_large"),
    body: Buffer.alloc(0),
  });
  helper.act.mockRejectedValueOnce(new ComputerUseError("action_outcome_unknown"));
  expect(await f.json("computer.act", input(binding))).toMatchObject(
    error("action_outcome_unknown"),
  );
  expect(await f.json("computer.act", input(binding))).toMatchObject(
    error("action_outcome_unknown"),
  );
  expect(helper.act).toHaveBeenCalledTimes(1);
});

it("names the occluding app in the device response and carries its metadata", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const binding = await f.bind();
  const code = "window_occluded";
  const recovery =
    "Once the blocker is gone, observe the target and determine what the action already did. " +
    "Do only the remaining work. If you cannot tell what already happened, ask the user.";
  const occluder = {
    pid: 123,
    bundleId: "com.apple.accessibility.universalAccessAuthWarn",
    app: "universalAccessAuthWarn",
    layer: 3,
    window: 18,
    bounds: [-200, 50, 120, 100],
  } satisfies NonNullable<ComputerUseError["occluder"]>;
  helper.act.mockRejectedValueOnce(new ComputerUseError(code, { occluder }));
  expect(await f.json("computer.act", input(binding))).toEqual({
    type: "response",
    ok: false,
    error: {
      code,
      message: expect.stringContaining(
        '"universalAccessAuthWarn" (pid 123, layer 3) covers the target window. It is a macOS permission alert. If it asks to let Rome Computer Use control this computer using accessibility features',
      ),
      details: { occluder },
    },
  });
  const alert = /It is a macOS permission alert/;
  const noBundle = {
    pid: 124,
    app: "universalAccessAuthWarn",
    layer: 0,
    window: 19,
    bounds: [0, 0, 461, 181],
  } satisfies NonNullable<ComputerUseError["occluder"]>;
  helper.act.mockRejectedValueOnce(new ComputerUseError(code, { occluder: noBundle }));
  expect(await f.json("computer.act", { ...input(binding), actionId: randomUUID() })).toMatchObject(
    { error: { message: expect.stringMatching(alert) } },
  );
  const sameName = { ...occluder, bundleId: "com.example.universalAccessAuthWarn" };
  helper.act.mockRejectedValueOnce(new ComputerUseError(code, { occluder: sameName }));
  expect(await f.json("computer.act", { ...input(binding), actionId: randomUUID() })).toMatchObject(
    { error: { message: expect.not.stringMatching(alert) } },
  );
  const other = { ...occluder, bundleId: "com.apple.TextEdit", app: "TextEdit", layer: 0 };
  helper.act.mockRejectedValueOnce(new ComputerUseError(code, { occluder: other }));
  expect(await f.json("computer.act", { ...input(binding), actionId: randomUUID() })).toMatchObject(
    {
      error: {
        message:
          'window_occluded: "TextEdit" (pid 123, layer 0) covers the target window. ' +
          "If it is a system prompt or alert, ask the user to answer it. " +
          recovery,
      },
    },
  );
  helper.act.mockRejectedValueOnce(new ComputerUseError(code));
  expect(await f.json("computer.act", { ...input(binding), actionId: randomUUID() })).toEqual({
    type: "response",
    ok: false,
    error: { code, message: recovery },
  });
});

it("seals input immediately on cancel during an audit wait and confirms only after helper cleanup", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  let allowAudit!: (seq: number) => void;
  const audit = {
    ...noAudit,
    start: async (action: string) => {
      if (action === "computer.act")
        return new Promise<number>((resolve) => {
          allowAudit = resolve;
        });
      if (action === "computer.cancel") throw new Error("disk failed");
      return 1;
    },
  };
  const f = executor(audit);
  const binding = await f.bind();
  const inputStarting = f.json("computer.act", input(binding));
  const stop = f.json("computer.cancel");
  expect(helper.cancel).toHaveBeenCalledTimes(1);
  allowAudit(2);
  expect(await inputStarting).toMatchObject(error("session_stopped"));
  expect(helper.act).not.toHaveBeenCalled();
  expect(await stop).toMatchObject({ result: canceled });
  await expect.poll(() => helper.closed).toBe(true);
  expect(await f.json("computer.cancel")).toMatchObject({ result: confirmed });
});

it("confirms cancel without waiting for discovery", async () => {
  expect(await executor().json("computer.cancel")).toMatchObject({ result: confirmed });
  expect(mock.discover).not.toHaveBeenCalled();

  const f = executor();
  let missing!: () => void;
  mock.discover.mockImplementationOnce(
    () =>
      new Promise<string>((_, reject) => {
        missing = () => reject(new ComputerUseError("computer_use_helper_missing"));
      }),
  );
  const opening = f.json("computer.request_access");
  await expect.poll(() => missing).toBeTypeOf("function");
  expect(await f.json("computer.cancel")).toMatchObject({ result: confirmed });
  expect((await f.binary("computer.cancel", {})).response).toMatchObject({ result: confirmed });
  expect(mock.discover).toHaveBeenCalledTimes(1);
  missing();
  await opening;
  expect(await f.json("computer.bind", { window: 1 })).toMatchObject(error("consent_required"));
  expect(mock.launch).not.toHaveBeenCalled();
});

it("waits for the helper to confirm cancel after a permission downgrade", async () => {
  const helper = fakeHelper();
  const revoke = pendingAccess();
  helper.accessStatus.mockReturnValueOnce(revoke.promise);
  let confirm!: (status: Results["status"]) => void;
  helper.status.mockReturnValueOnce(
    new Promise((resolve) => {
      confirm = resolve;
    }),
  );
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  await f.bind();
  revoke.resolve({
    status: "needs_system_permission",
    revision: 2,
    missing: ["accessibility"],
    guideOpened: false,
  });
  await expect
    .poll(() => f.json("computer.status"))
    .toMatchObject({
      result: { status: "needs_system_permission" },
    });

  expect(await f.json("computer.cancel")).toMatchObject({ result: canceled });
  expect(helper.cancel).toHaveBeenCalledTimes(1);
  await expect.poll(() => helper.status.mock.calls.length).toBe(1);
  expect(await f.json("computer.cancel")).toMatchObject({ result: canceled });
  expect(helper.closed).toBe(false);
  confirm({ instance: helper.instanceId, ...confirmed });
  await expect.poll(() => f.json("computer.cancel")).toMatchObject({ result: confirmed });
  expect(helper.closed).toBe(true);
});

it("aborts consent before confirming that no input was admitted", async () => {
  let started!: (signal: AbortSignal) => void;
  const launching = new Promise<AbortSignal>((resolve) => {
    started = resolve;
  });
  mock.launch.mockImplementationOnce(({ signal }: { signal: AbortSignal }) => {
    started(signal);
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new ComputerUseError("request_aborted")), {
        once: true,
      }),
    );
  });
  const f = executor();
  const opening = f.json("computer.request_access");
  const signal = await launching;
  expect(await f.json("computer.cancel")).toMatchObject({ result: confirmed });
  expect(signal.aborted).toBe(true);
  const request = (await opening)!.result;
  expect(request.status).toBe("pending_consent");
  expect(await f.json("computer.status", { requestId: request.requestId })).toMatchObject({
    result: { status: "cancelled", revision: 2 },
  });
  expect(await f.json("system.info")).toMatchObject({
    result: {
      actions: [
        "system.info",
        "exec",
        "fs.list",
        "fs.mkdir",
        "computer.request_access",
        "computer.status",
        "computer.cancel",
      ],
      capabilities: [{ state: "off" }],
      usage: { "computer.cancel": expect.stringContaining("No arguments") },
    },
  });
});

it("closes an unconfirmed helper and retains the terminal cancel result", async () => {
  const helper = fakeHelper();
  helper.status.mockResolvedValue({ instance: helper.instanceId, ...canceled });
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const binding = await f.bind();
  expect(await f.json("computer.cancel")).toMatchObject({ result: canceled });
  await expect.poll(() => helper.closed, { timeout: 3000 }).toBe(true);
  expect(await f.json("computer.cancel")).toMatchObject({ result: canceled });
  expect(await f.json("computer.act", input(binding))).toMatchObject(error("session_stopped"));
  expect(helper.cancel).toHaveBeenCalledTimes(1);
});

it("preserves an unconfirmed stop and its window across refused and audited access requests", async () => {
  const helper = fakeHelper();
  helper.status.mockResolvedValue({ instance: helper.instanceId, ...canceled });
  mock.launch.mockResolvedValueOnce(helper).mockResolvedValueOnce(fakeHelper());
  let refuse = false;
  const f = executor({
    ...noAudit,
    start: async (action) => (refuse && action === "computer.request_access" ? null : 1),
  });
  await f.bind();
  await f.authorize(other);
  expect(await f.json("computer.cancel")).toMatchObject({ result: canceled });
  await expect.poll(() => helper.closed, { timeout: 3000 }).toBe(true);
  expect(helper.status).toHaveBeenCalled();
  refuse = true;
  expect(await f.json("computer.request_access")).toMatchObject(error("audit_unavailable"));
  expect(await f.json("computer.cancel")).toMatchObject({ result: canceled });
  refuse = false;
  expect(await f.json("computer.request_access")).toMatchObject(error("session_stopped"));
  expect(await f.json("computer.bind", { window: 1 }, other)).toMatchObject(
    error("window_already_bound"),
  );
  expect(mock.launch).toHaveBeenCalledTimes(2);
});

it("coalesces audited replacements and honors the active peer limit", async () => {
  const host = new ComputerUseHost({ launch: async () => new Promise(() => {}) });
  cleanups.push(() => host.disconnect());
  await runHost(host, "computer.cancel");
  const auditing = host.prepare("computer.request_access", peer, {})!;
  await runHost(host, "computer.cancel");
  expect((await auditing.run()).response).toMatchObject(error("session_stopped"));
  auditing.release();
  const others = Array.from({ length: 8 }, () => randomUUID());
  for (const id of others) await runHost(host, "computer.request_access", {}, id);
  expect(await runHost(host, "computer.request_access")).toMatchObject(error("busy"));
  expect(await runHost(host, "computer.cancel")).toMatchObject({ result: confirmed });
  await runHost(host, "computer.cancel", {}, others[0]);
  const requests = Array.from(
    { length: 2 },
    () => host.prepare("computer.request_access", peer, {})!,
  );
  try {
    const [first, second] = await Promise.all(requests.map((r) => r.run()));
    expect(first.response).toMatchObject({
      result: { status: "pending_consent", requestId: expect.any(String) },
    });
    expect(second.response).toMatchObject({
      result: { requestId: (first.response as { result: { requestId: string } }).result.requestId },
    });
  } finally {
    for (const request of requests) request.release();
  }
});

it.each(["cancel", "disconnect"])("does not revive discovery after %s", async (stop) => {
  let found!: (path: string) => void;
  mock.discover.mockImplementation(
    () =>
      new Promise<string>((resolve) => {
        found = resolve;
      }),
  );
  const host = new ComputerUseHost();
  cleanups.push(() => host.disconnect());
  const requests = [
    runHost(host, "computer.request_access"),
    runHost(host, "computer.request_access"),
  ];
  expect(mock.discover).toHaveBeenCalledTimes(1);
  expect(await runHost(host, "computer.status")).toMatchObject({ result: { status: "idle" } });
  if (stop === "cancel") await runHost(host, "computer.cancel");
  else host.disconnect();
  found("/fake/helper.app");
  for (const response of await Promise.all(requests))
    expect(response).toMatchObject(
      error(stop === "cancel" ? "session_stopped" : "connection_closed"),
    );
  expect(await runHost(host, "computer.status")).toMatchObject({ result: { status: "idle" } });
  expect(mock.launch).not.toHaveBeenCalled();
});

it("retains method_unavailable from a helper missing initial access", async () => {
  mock.launch.mockRejectedValueOnce(new ComputerUseError("method_unavailable"));
  const f = executor();
  const { requestId } = (await f.json("computer.request_access"))!.result;
  expect(await f.json("computer.status", { requestId })).toMatchObject({
    result: { status: "cancelled", reason: "method_unavailable", requestId, revision: 2 },
  });
});

it("retains the launch validation error for an existing but incomplete helper app", async () => {
  const root = await mkdtemp(join(tmpdir(), "rome-cu-invalid-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const app = join(root, "Rome Computer Use.app");
  await mkdir(app);
  const host = new ComputerUseHost({
    discover: () => discovery.discoverHelper({ platform: "darwin", envPath: app }),
    launch: (options) =>
      bridge.ComputerUseBridge.launch({
        ...options,
        launcher: () => {
          throw new Error("unexpected launch");
        },
      }),
  });
  cleanups.push(() => host.disconnect());
  const request = await runHost(host, "computer.request_access");
  if (!request.ok) throw new Error("Expected a request ID");
  const { requestId } = request.result as { requestId: string };
  await expect
    .poll(() => runHost(host, "computer.status", { requestId }))
    .toMatchObject({
      result: { status: "cancelled", reason: "invalid_helper_bundle", requestId },
    });
});

it.each([
  "access_status",
  "disconnect",
])("reports local revocation via %s to an idle authorized peer", async (via) => {
  const helper = fakeHelper();
  let revoke!: (cause: ComputerUseError) => void;
  helper.accessStatus.mockImplementation(
    () =>
      new Promise((_, reject) => {
        revoke = reject;
      }),
  );
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  await f.authorize();
  const { requestId, revision } = (await f.json("computer.status"))!.result;
  expect(helper.accessStatus).toHaveBeenCalledWith(1, expect.any(Object));
  if (via === "access_status") revoke(new ComputerUseError("session_stopped"));
  else helper.close();
  await Promise.resolve();
  expect(await f.json("computer.status", { requestId })).toMatchObject({
    result: { status: "cancelled", revision: revision + 1 },
  });
  expect(helper.closed).toBe(true);
});

it("shares a live permission recheck and returns the downgrade on the same request", async () => {
  const helper = fakeHelper();
  const guide = pendingAccess();
  helper.openPermissionGuide.mockReturnValueOnce(guide.promise);
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const binding = await f.bind();
  const { requestId, revision } = (await f.json("computer.status"))!.result;
  const requests = Promise.all([
    f.json("computer.request_access"),
    f.json("computer.request_access"),
  ]);
  await expect.poll(() => helper.openPermissionGuide.mock.calls.length).toBe(1);
  const missing: Results["access_status"] = {
    status: "needs_system_permission",
    missing: ["accessibility"],
    guideOpened: true,
    revision: 2,
  };
  guide.resolve(missing);
  for (const result of await requests)
    expect(result).toMatchObject({
      ok: true,
      result: { ...missing, requestId, revision: revision + 1 },
    });
  expect(await f.json("computer.act", input(binding))).toMatchObject(
    error("accessibility_permission_required"),
  );
  expect(helper.act).not.toHaveBeenCalled();
  expect(mock.launch).toHaveBeenCalledTimes(1);
});

it("reports lost Accessibility before and after the watch wakes, then requires a new binding", async () => {
  const helper = fakeHelper();
  const revoke = pendingAccess();
  const recover = pendingAccess();
  const staleGuide = pendingAccess();
  helper.accessStatus.mockReturnValueOnce(revoke.promise).mockReturnValueOnce(recover.promise);
  helper.openPermissionGuide.mockReturnValueOnce(staleGuide.promise);
  mock.launch.mockResolvedValueOnce(helper).mockResolvedValueOnce(fakeHelper());
  const f = executor();
  const binding = await f.bind();
  const { requestId, revision } = (await f.json("computer.status"))!.result;
  helper.act.mockRejectedValueOnce(new ComputerUseError("accessibility_permission_required"));
  expect(await f.json("computer.act", input(binding))).toMatchObject(
    error("accessibility_permission_required"),
  );

  const rechecking = f.json("computer.request_access");
  await expect.poll(() => helper.openPermissionGuide.mock.calls.length).toBe(1);
  revoke.resolve({
    status: "needs_system_permission",
    revision: 2,
    missing: ["accessibility"],
    guideOpened: false,
  });
  await expect
    .poll(() => f.json("computer.status"))
    .toMatchObject({
      result: { status: "needs_system_permission", revision: revision + 1, requestId },
    });
  staleGuide.resolve({ status: "authorized", revision: 1 });
  expect(await rechecking).toMatchObject({
    result: { status: "needs_system_permission", revision: revision + 1 },
  });
  expect(await f.json("computer.act", { ...input(binding), actionId: randomUUID() })).toMatchObject(
    error("accessibility_permission_required"),
  );
  expect(await f.json("computer.act", input(randomUUID()))).toMatchObject(
    error("binding_not_found"),
  );
  expect(helper.act).toHaveBeenCalledTimes(1);
  const otherBinding = await f.bind(other);
  expect(otherBinding).toBeDefined();
  helper.openPermissionGuide.mockResolvedValueOnce({
    status: "needs_system_permission",
    revision: 3,
    missing: ["accessibility"],
    guideOpened: true,
  });
  expect(await f.json("computer.request_access")).toMatchObject({
    result: {
      status: "needs_system_permission",
      revision: revision + 2,
      requestId,
      guideOpened: true,
    },
  });
  recover.resolve({ status: "authorized", revision: 4 });
  await expect
    .poll(() => f.json("computer.status"))
    .toMatchObject({
      result: { status: "authorized", revision: revision + 3, requestId },
    });
  expect(await f.json("computer.act", input(binding))).toMatchObject(error("binding_not_found"));
  expect(await f.json("computer.bind", { window: 1 })).toMatchObject(error("window_already_bound"));
  await f.json("computer.unbind", { binding: otherBinding }, other);
  const rebound = (await f.json("computer.bind", { window: 1 }))!.result.binding;
  expect(rebound).not.toBe(binding);
  expect(await f.json("computer.act", input(rebound))).toMatchObject({ ok: true });
});

it("replays a successful action only while its binding is live and checks a new action on revocation", async () => {
  const helper = fakeHelper();
  const revoke = pendingAccess();
  helper.accessStatus.mockReturnValueOnce(revoke.promise);
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const binding = await f.bind();
  const first = input(binding);
  const next = { ...first, actionId: randomUUID() };
  const success = { result: { binding, actionId: first.actionId, dispatched: true } };
  const denied = error("accessibility_permission_required");

  expect(await f.json("computer.act", first)).toMatchObject(success);
  helper.act.mockRejectedValue(new ComputerUseError("accessibility_permission_required"));
  expect(await f.json("computer.act", first)).toMatchObject(success);
  expect(helper.act).toHaveBeenCalledTimes(1);
  expect(await f.json("computer.act", next)).toMatchObject(denied);
  expect(helper.act).toHaveBeenCalledTimes(2);

  revoke.resolve({
    status: "needs_system_permission",
    revision: 2,
    missing: ["accessibility"],
    guideOpened: false,
  });
  await expect
    .poll(() => f.json("computer.status"))
    .toMatchObject({
      result: { status: "needs_system_permission" },
    });
  expect(await f.json("computer.act", first)).toMatchObject(denied);
  expect(await f.json("computer.act", next)).toMatchObject(denied);
  expect(helper.act).toHaveBeenCalledTimes(2);
});

it.each([
  ["cancel", "session_stopped"],
  ["permission expiry", "binding_not_found"],
] as const)("checks a revoked binding after %s before reporting missing permissions", async (end, code) => {
  const helper = fakeHelper();
  const revoke = pendingAccess();
  helper.accessStatus.mockReturnValueOnce(revoke.promise);
  mock.launch.mockResolvedValue(helper);
  let now = 0;
  const permissionTtlMs = 300_000;
  const host = new ComputerUseHost({ now: () => now, permissionTtlMs });
  cleanups.push(() => host.disconnect());
  await authorizeHost(host);
  const bound = await runHost(host, "computer.bind", { window: 1 });
  if (!bound.ok) throw new Error("Expected a binding");
  const { binding } = bound.result as { binding: string };
  revoke.resolve({
    status: "needs_system_permission",
    revision: 2,
    missing: ["accessibility"],
    guideOpened: false,
  });
  await expect
    .poll(() => runHost(host, "computer.status"))
    .toMatchObject({
      result: { status: "needs_system_permission" },
    });

  // Exercise the action's guard independently of the session check in prepare().
  const session = host["peerSlots"].get(peer)!;
  const act = () => host["operations"]["computer.act"].run(session, input(binding));
  await expect(act()).rejects.toMatchObject({ code: "accessibility_permission_required" });
  if (end === "cancel") {
    await runHost(host, "computer.cancel");
  } else {
    now += permissionTtlMs;
  }
  await expect(act()).rejects.toMatchObject({ code });
  if (end === "cancel") {
    expect(session.revokedBindings?.has(binding)).toBe(false);
  } else {
    expect(helper.closed).toBe(true);
  }
  expect(await runHost(host, "computer.act", input(binding))).toMatchObject(error(code));
  expect(helper.act).not.toHaveBeenCalled();
});

it("keeps authorization when an earlier guide refocus times out", async () => {
  const helper = fakeHelper();
  helper.initialAccess = {
    status: "needs_system_permission",
    missing: ["accessibility"],
    guideOpened: true,
    revision: 1,
  };
  let grant!: (access: Results["access_status"]) => void;
  let rejectGuide!: (error: ComputerUseError) => void;
  helper.accessStatus.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        grant = resolve;
      }),
  );
  helper.openPermissionGuide.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectGuide = reject;
      }),
  );
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const { requestId } = (await f.json("computer.request_access"))!.result;
  expect(await f.json("computer.request_access")).toMatchObject({
    result: { status: "needs_system_permission" },
  });
  grant({ status: "authorized", revision: 2 });
  await expect
    .poll(() => f.json("computer.status", { requestId }))
    .toMatchObject({ result: { status: "authorized" } });
  rejectGuide(new ComputerUseError("request_timeout"));
  await Promise.resolve();
  expect(await f.json("computer.status", { requestId })).toMatchObject({
    result: { status: "authorized", revision: 3 },
  });
  expect(helper.closed).toBe(false);
});

it("aborts launch and closes active bridges immediately on disconnect", async () => {
  const f = executor();
  let started!: (signal: AbortSignal) => void;
  const launching = new Promise<AbortSignal>((resolve) => {
    started = resolve;
  });
  mock.launch.mockImplementationOnce(({ signal }: { signal: AbortSignal }) => {
    started(signal);
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new ComputerUseError("request_aborted")), {
        once: true,
      }),
    );
  });
  const pending = await f.json("computer.request_access");
  const signal = await launching;
  f.exec.disconnect();
  expect(signal.aborted).toBe(true);
  expect(await f.json("computer.status", { requestId: pending!.result.requestId })).toMatchObject({
    result: { status: "cancelled" },
  });

  const first = fakeHelper();
  const replacement = fakeHelper();
  mock.launch.mockResolvedValueOnce(first).mockResolvedValueOnce(replacement);
  const old = await f.bind();
  f.exec.disconnect();
  expect(first.closed).toBe(true);
  const current = await f.bind();
  expect(current).not.toBe(old);
  expect(await f.json("computer.act", input(old))).toMatchObject(error("binding_not_found"));
  expect(replacement.act).not.toHaveBeenCalled();
});

it("expires a binding and closes its helper within a bounded session lease", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const host = new ComputerUseHost({ discover: discoverHelper, sessionTtlMs: 20 });
  cleanups.push(() => host.disconnect());
  await authorizeHost(host);
  const bind = host.prepare("computer.bind", peer, { window: 1 })!;
  const bound = await bind.run();
  bind.release();
  expect(bound.response).toMatchObject({ ok: true });
  const binding = (bound.response as { result: { binding: string } }).result.binding;
  await delay(30);
  expect(helper.closed).toBe(true);
  const act = host.prepare("computer.act", peer, input(binding))!;
  expect((await act.run()).response).toMatchObject(error("binding_not_found"));
  act.release();
});

it("keeps holding windows on unconfirmed local revocation even after sessionTtlMs elapses", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValueOnce(helper).mockResolvedValueOnce(fakeHelper());
  const host = new ComputerUseHost({ discover: discoverHelper, sessionTtlMs: 30 });
  cleanups.push(() => host.disconnect());
  await authorizeHost(host);
  const run = async (action: string, args: unknown, from = peer) => {
    const op = host.prepare(action, from, args)!;
    try {
      return (await op.run()).response;
    } finally {
      op.release();
    }
  };
  expect(await run("computer.bind", { window: 1 })).toMatchObject({ ok: true });
  helper.onCancelRequested.mock.calls[0][0]();
  await delay(50);
  await authorizeHost(host, other);
  expect(await run("computer.cancel", undefined)).toMatchObject({ result: canceled });
  expect(await run("computer.bind", { window: 1 }, other)).toMatchObject(
    error("window_already_bound"),
  );
  helper.close(new ComputerUseError("session_stopped"));
  expect(await run("computer.cancel", undefined)).toMatchObject({ result: confirmed });
  expect(await run("computer.bind", { window: 1 }, other)).toMatchObject({ ok: true });
});

it.each([
  "local",
  "remote",
])("releases windows after an unconfirmed %s stop when the helper exits", async (stop) => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValueOnce(helper).mockResolvedValue(fakeHelper());
  const isProcessAlive = rs.fn(() => true);
  const host = new ComputerUseHost({ isProcessAlive, stopPollMs: 5 });
  cleanups.push(() => host.disconnect());
  await authorizeHost(host);
  await authorizeHost(host, other);
  expect(await runHost(host, "computer.bind", { window: 1 })).toMatchObject({ ok: true });

  if (stop === "local") {
    helper.onCancelRequested.mock.calls[0][0]();
    helper.close();
  } else {
    helper.status.mockResolvedValue({ instance: helper.instanceId, ...canceled });
    expect(await runHost(host, "computer.cancel")).toMatchObject({ result: canceled });
  }
  await expect.poll(() => helper.closed, { timeout: 3_000 }).toBe(true);
  await expect.poll(() => isProcessAlive.mock.calls.length).toBeGreaterThan(0);
  expect(isProcessAlive).toHaveBeenCalledWith(helper.helperPid);
  expect(await runHost(host, "computer.cancel")).toMatchObject({ result: canceled });
  expect(await runHost(host, "computer.bind", { window: 1 }, other)).toMatchObject(
    error("window_already_bound"),
  );
  expect(await runHost(host, "computer.request_access")).toMatchObject(error("session_stopped"));

  isProcessAlive.mockReturnValue(false);
  await expect.poll(() => runHost(host, "computer.cancel")).toMatchObject({ result: confirmed });
  expect(await runHost(host, "computer.bind", { window: 1 }, other)).toMatchObject({ ok: true });
  expect(await runHost(host, "computer.request_access")).toMatchObject({ ok: true });
});

it("coalesces requests, keeps status private and read-only, and starts the lease only when ready", async () => {
  let now = 0;
  const helper = fakeHelper();
  let consent!: (bridge: typeof helper) => void;
  mock.launch.mockImplementation(
    () =>
      new Promise((resolve) => {
        consent = resolve;
      }),
  );
  const missing = ["screen_recording"] as const;
  const waiting: Results["access_status"] = {
    status: "needs_system_permission",
    revision: 1,
    missing: [...missing],
    guideOpened: false,
  };
  let grant!: (access: Results["access_status"]) => void;
  helper.initialAccess = waiting;
  helper.accessStatus.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        grant = resolve;
      }),
  );
  helper.openPermissionGuide.mockResolvedValue({ ...waiting, revision: 2, guideOpened: true });
  const host = new ComputerUseHost({ now: () => now });
  cleanups.push(() => host.disconnect());
  const call = (action: string, args?: unknown, from?: string) => runHost(host, action, args, from);
  expect(await call("computer.status")).toMatchObject({ result: { status: "idle" } });
  expect(await call("computer.windows")).toMatchObject(error("consent_required"));
  expect(await call("computer.bind", { window: 1 })).toMatchObject(error("consent_required"));
  expect(mock.discover).not.toHaveBeenCalled();
  const [first, second] = await Promise.all([
    call("computer.request_access"),
    call("computer.request_access"),
  ]);
  expect(first).toEqual(second);
  if (!first.ok) throw new Error("Expected a request ID");
  const { requestId } = first.result as { requestId: string };
  const details = { requestId, revision: 1, expiresInMs: 180_000 };
  expect(first.result).toEqual({ ...details, status: "pending_consent" });
  for (const action of ["computer.windows", "computer.bind"]) {
    expect(await call(action, action.endsWith("bind") ? { window: 1 } : {})).toMatchObject({
      error: { code: "pending_consent", details },
    });
  }
  expect(await call("computer.status", { requestId }, other)).toMatchObject({
    result: { status: "not_found", requestId },
  });
  await expect.poll(() => consent).toBeTypeOf("function");
  now = 170_000;
  consent(helper);
  await expect
    .poll(() => call("computer.status", { requestId }))
    .toMatchObject({ result: { status: "needs_system_permission" } });
  const permissions = { requestId, revision: 2, expiresInMs: 300_000, missing, guideOpened: false };
  for (const action of ["computer.windows", "computer.bind"]) {
    expect(await call(action, action.endsWith("bind") ? { window: 1 } : {})).toMatchObject({
      error: { code: "needs_system_permission", details: permissions },
    });
  }
  expect(helper.openPermissionGuide).not.toHaveBeenCalled();
  expect(helper.bind).not.toHaveBeenCalled();
  expect(helper.windows).not.toHaveBeenCalled();
  now += 299_000;
  expect(await call("computer.request_access")).toMatchObject({
    result: { ...permissions, expiresInMs: 1000 },
  });
  expect(helper.openPermissionGuide).toHaveBeenCalledTimes(1);
  expect(await call("computer.status")).toMatchObject({
    result: { revision: 3, guideOpened: true, expiresInMs: 1000 },
  });
  grant({ status: "authorized", revision: 3 });
  await expect
    .poll(() => call("computer.status"))
    .toMatchObject({
      result: { status: "authorized", requestId, revision: 4, expiresInMs: 300_000 },
    });
  expect(await call("computer.request_access")).toEqual(await call("computer.status"));
  expect(await call("computer.bind", { window: 1 })).toMatchObject({ ok: true });
  expect(mock.launch).toHaveBeenCalledTimes(1);
});

it.each([
  "consent_denied",
  "consent_expired",
] as const)("retains %s by request ID after a new request", async (code) => {
  mock.launch.mockRejectedValueOnce(new ComputerUseError(code)).mockResolvedValueOnce(fakeHelper());
  const f = executor();
  const { requestId } = (await f.json("computer.request_access"))!.result;
  await expect
    .poll(() => f.json("computer.status", { requestId }))
    .toMatchObject({ result: { status: code, requestId, revision: 2 } });
  expect(await f.json("computer.status")).toMatchObject({ result: { status: "idle" } });
  await f.authorize();
  expect(await f.json("computer.status", { requestId })).toMatchObject({
    result: { status: code, revision: 2 },
  });
  expect(await f.json("computer.status", { requestId }, other)).toMatchObject({
    result: { status: "not_found" },
  });
});

it.each([
  "cancel",
  "disconnect",
  "helper_exit",
  "local_stop",
  "permissions_expired",
] as const)("ignores a late permission grant after %s", async (stop) => {
  const helper = fakeHelper();
  const missing = ["accessibility", "screen_recording"] as const;
  let grant!: (access: Results["access_status"]) => void;
  helper.initialAccess = {
    status: "needs_system_permission",
    revision: 1,
    missing: [...missing],
    guideOpened: true,
  };
  helper.accessStatus.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        grant = resolve;
      }),
  );
  mock.launch.mockResolvedValueOnce(helper).mockResolvedValueOnce(fakeHelper());
  const host = new ComputerUseHost({
    permissionTtlMs: stop === "permissions_expired" ? 35 : 300_000,
  });
  cleanups.push(() => host.disconnect());
  const request = await runHost(host, "computer.request_access");
  if (!request.ok) throw new Error("Expected a request ID");
  const { requestId } = request.result as { requestId: string };
  await expect.poll(() => grant, { interval: 1 }).toBeTypeOf("function");
  if (stop === "cancel") {
    expect(await runHost(host, "computer.cancel")).toMatchObject({ result: confirmed });
    expect(helper.cancel).not.toHaveBeenCalled();
  }
  if (stop === "disconnect") host.disconnect();
  if (stop === "helper_exit") helper.close();
  if (stop === "local_stop") helper.close(new ComputerUseError("session_stopped"));
  const outcome =
    stop === "permissions_expired" ? { status: stop, missing } : { status: "cancelled" };
  await expect
    .poll(() => runHost(host, "computer.status", { requestId }))
    .toMatchObject({ result: { ...outcome, requestId, revision: 3 } });
  expect(helper.closed).toBe(true);
  await authorizeHost(host);
  grant({ status: "authorized", revision: 2 });
  expect(await runHost(host, "computer.status", { requestId })).toMatchObject({
    result: { ...outcome, requestId, revision: 3 },
  });
  expect(await runHost(host, "computer.status")).toMatchObject({
    result: { status: "authorized", revision: 2, requestId: expect.not.stringMatching(requestId) },
  });
});

it("expires outstanding consent, closes a late helper and forgets the terminal ID after retention", async () => {
  rs.useFakeTimers();
  cleanups.push(() => rs.useRealTimers());
  let consent!: (bridge: ReturnType<typeof fakeHelper>) => void;
  mock.launch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        consent = resolve;
      }),
  );
  const host = new ComputerUseHost({ consentTtlMs: 30, terminalTtlMs: 150, now: Date.now });
  cleanups.push(() => host.disconnect());
  const request = await runHost(host, "computer.request_access");
  if (!request.ok) throw new Error("Expected a request ID");
  const { requestId } = request.result as { requestId: string };
  const status = () => runHost(host, "computer.status", { requestId });
  await rs.advanceTimersByTimeAsync(30);
  expect(await status()).toMatchObject({ result: { status: "pending_consent", expiresInMs: 0 } });
  await rs.advanceTimersByTimeAsync(10_000);
  expect(await status()).toMatchObject({ result: { status: "consent_expired", revision: 2 } });
  const late = fakeHelper();
  consent(late);
  await Promise.resolve();
  expect(late.closed).toBe(true);
  expect(late.accessStatus).not.toHaveBeenCalled();
  await rs.advanceTimersByTimeAsync(150);
  expect(await status()).toMatchObject({ result: { status: "not_found", requestId } });
});

it("accepts the permission guide reply after the displayed consent deadline", async () => {
  rs.useFakeTimers();
  cleanups.push(() => rs.useRealTimers());
  const helper = fakeHelper();
  helper.initialAccess = {
    status: "needs_system_permission",
    revision: 1,
    missing: ["accessibility"],
    guideOpened: true,
  };
  let allow!: (result: typeof helper) => void;
  mock.launch.mockReturnValue(
    new Promise<typeof helper>((resolve) => {
      allow = resolve;
    }),
  );
  const host = new ComputerUseHost({ now: Date.now });
  cleanups.push(() => host.disconnect());
  const request = await runHost(host, "computer.request_access");
  if (!request.ok) throw new Error("Expected a request ID");
  const { requestId } = request.result as { requestId: string };
  expect(request.result).toMatchObject({ status: "pending_consent", expiresInMs: 180_000 });
  expect(mock.launch).toHaveBeenCalledWith(
    expect.objectContaining({ consentDialogTimeoutMs: 180_000 }),
  );
  await rs.advanceTimersByTimeAsync(181_000);
  for (const action of ["computer.status", "computer.request_access"]) {
    expect(await runHost(host, action)).toMatchObject({
      result: { requestId, status: "pending_consent", expiresInMs: 0 },
    });
  }
  allow(helper);
  await Promise.resolve();
  expect(await runHost(host, "computer.status", { requestId })).toMatchObject({
    result: {
      status: "needs_system_permission",
      guideOpened: true,
      revision: 2,
      expiresInMs: 300_000,
    },
  });
  expect(mock.launch).toHaveBeenCalledTimes(1);
});

it("bounds terminal records without evicting another watcher's unexpired result", async () => {
  const host = new ComputerUseHost({ launch: async () => new Promise(() => {}) });
  cleanups.push(() => host.disconnect());
  let oldest = "";
  for (let index = 0; index < 64; index++) {
    const response = await runHost(host, "computer.request_access");
    if (!response.ok) throw new Error("Expected a request ID");
    oldest ||= (response.result as { requestId: string }).requestId;
    await runHost(host, "computer.cancel");
  }
  expect(await runHost(host, "computer.request_access")).toMatchObject(error("busy"));
  expect(await runHost(host, "computer.status", { requestId: oldest })).toMatchObject({
    result: { status: "cancelled", requestId: oldest, revision: 2 },
  });
  expect(await runHost(host, "computer.request_access", {}, other)).toMatchObject({
    result: { status: "pending_consent", revision: 1 },
  });
});

it("completes a peer-bound remote challenge once, before starting consent", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const certificateChain = [Buffer.from("leaf").toString("base64")];
  const digest = createHash("sha256").update("leaf").digest("hex");
  const recipient = { nodeId: "target-node", peerId: peer };
  const hello: AuthorizationChallenge = {
    instance: randomUUID(),
    helperPid: 456,
    challenge: Buffer.alloc(32, 3).toString("base64"),
    authVersion: 2,
    verifiedOrigin: "rome_cloud",
    certificateDigest: digest,
    ...recipient,
  };
  let holdConsent: (() => void) | undefined;
  let now = 0;
  let launches = 0;
  const request = "computer.request_access";
  const host = new ComputerUseHost({ now: () => now, deviceId: () => recipient.nodeId });
  mock.launch.mockImplementation(
    async (options: Parameters<typeof ComputerUseBridge.launch>[0]) => {
      launches++;
      hello.challenge = Buffer.alloc(32, launches).toString("base64");
      if (!options.controller) throw new Error("expected a controller");
      const claim = options.controller;
      expect(options.consentMode).toBe("session_only");
      expect(claim).toMatchObject({
        publicKey: key,
        scope: "remote",
        certificateChain,
        ...recipient,
      });
      expect(await runHost(host, request, {})).toMatchObject(error("busy"));
      await claim.sign(authorizationPayload(hello, process.pid, claim), options.signal!, hello);
      if (holdConsent)
        await new Promise<void>((resolve) => {
          holdConsent = resolve;
        });
      return { ...fakeHelper(), verifiedOrigin: "rome_cloud" as const };
    },
  );
  cleanups.push(() => host.disconnect());
  const begin = async () => {
    const reply = await runHost(host, request, {
      controller: { publicKey: key, certificateChain },
    });
    expect(reply).toMatchObject({
      ok: true,
      result: { status: "challenge_required", hostPid: process.pid, ...hello },
    });
    if (!reply.ok) throw new Error("missing challenge");
    return reply.result as typeof hello & { challengeId: string; hostPid: number };
  };
  const response = (challenge: Awaited<ReturnType<typeof begin>>, expected = recipient) => ({
    challengeId: challenge.challengeId,
    signature: sign(
      null,
      authorizationPayload(challenge, challenge.hostPid, {
        publicKey: key,
        scope: "remote",
        certificateChain,
        ...expected,
      }),
      privateKey,
    ).toString("base64"),
  });
  const mismatched = await begin();
  const otherRecipient = { nodeId: "other-node", peerId: other };
  const wrongRecipient = response({ ...mismatched, ...otherRecipient }, otherRecipient);
  expect(await runHost(host, request, wrongRecipient)).toMatchObject(error("auth_failed"));
  expect(await runHost(host, "computer.status")).toMatchObject({ result: { status: "idle" } });
  const first = await begin();
  now += 1_000;
  expect(await runHost(host, request, {})).toMatchObject({
    ok: true,
    result: { ...first, expiresInMs: 59_000 },
  });
  let finish = response(first);
  expect(await runHost(host, request, finish, other)).toMatchObject(error("auth_failed"));
  expect(await runHost(host, request, { ...finish, challengeId: randomUUID() })).toMatchObject(
    error("auth_failed"),
  );
  expect(await runHost(host, "computer.windows")).toMatchObject(error("challenge_required"));
  expect(await runHost(host, "computer.status", {}, other)).toMatchObject({
    result: { status: "idle" },
  });
  expect(await runHost(host, request, { controller: { publicKey: key } })).toMatchObject(
    error("busy"),
  );
  expect(launches).toBe(2);
  const awaitingAudit = host.prepare(request, peer, finish)!;
  try {
    expect(
      await runHost(host, request, { ...finish, signature: Buffer.alloc(64).toString("base64") }),
    ).toMatchObject(error("auth_failed"));
    expect((await awaitingAudit.run()).response).toMatchObject(error("auth_failed"));
  } finally {
    awaitingAudit.release();
  }
  expect(await runHost(host, request, finish)).toMatchObject(error("auth_failed"));

  const expired = await begin();
  const afterAudit = host.prepare(request, peer, response(expired))!;
  const afterRemoval = host.prepare(request, peer, response(expired))!;
  now += 60_000;
  try {
    expect((await afterAudit.run()).response).toMatchObject(error("auth_failed"));
    expect((await afterRemoval.run()).response).toMatchObject(error("auth_failed"));
  } finally {
    afterAudit.release();
    afterRemoval.release();
  }
  expect(
    await runHost(host, request, { ...finish, challengeId: expired.challengeId }),
  ).toMatchObject(error("auth_failed"));
  expect(await runHost(host, "computer.status")).toMatchObject({ result: { status: "idle" } });

  const fresh = await begin();
  expect(await runHost(host, request, { ...finish, challengeId: fresh.challengeId })).toMatchObject(
    error("auth_failed"),
  );
  holdConsent = () => {};
  finish = response(await begin());
  const cancelledAfterConsent = host.prepare(request, peer, finish)!;
  try {
    expect(await runHost(host, request, finish)).toMatchObject({
      result: { status: "pending_consent" },
    });
    expect(await runHost(host, "computer.cancel")).toMatchObject({
      result: { stop: "stop_confirmed" },
    });
    expect((await cancelledAfterConsent.run()).response).toMatchObject(error("auth_failed"));
  } finally {
    holdConsent();
    holdConsent = undefined;
    cancelledAfterConsent.release();
  }

  finish = response(await begin());
  const results = await Promise.all([
    runHost(host, request, finish),
    runHost(host, request, finish),
  ]);
  expect(results).toMatchObject([{ result: { status: "pending_consent" } }, error("auth_failed")]);
  await expect
    .poll(() => runHost(host, "computer.status"))
    .toMatchObject({ result: { status: "authorized", verifiedOrigin: "rome_cloud" } });
  expect(launches).toBe(6);
});

it("returns the helper's certificate rejection to the first request and releases the peer", async () => {
  const host = new ComputerUseHost({ deviceId: () => "target-node" });
  cleanups.push(() => host.disconnect());
  mock.launch
    .mockRejectedValueOnce(new ComputerUseError("invalid_certificate"))
    .mockResolvedValueOnce(fakeHelper());
  const controller = {
    publicKey: "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=",
    label: "Test",
    certificateChain: ["AAAA"],
  };
  expect(await runHost(host, "computer.request_access", { controller })).toMatchObject(
    error("invalid_certificate"),
  );
  expect(await runHost(host, "computer.status")).toMatchObject({ result: { status: "idle" } });
  expect(
    await runHost(host, "computer.request_access", {
      controller: { ...controller, scope: "local" },
    }),
  ).toMatchObject(error("invalid_request"));
  expect(
    await runHost(host, "computer.request_access", {
      controller: { ...controller, certificateChain: null },
    }),
  ).toMatchObject(error("invalid_request"));
  await authorizeHost(host);
  expect(mock.launch.mock.calls[1][0]).not.toHaveProperty("controller");
});

it("uses the executor device and gateway peer for certified requests before helper discovery", async () => {
  let deviceId: string | undefined;
  const host = executor(noAudit, undefined, { deviceId: () => deviceId });
  const request = "computer.request_access";
  const controller = {
    publicKey: "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=",
    certificateChain: ["AAAA"],
  };
  expect(await host.json(request, { controller })).toMatchObject(error("invalid_request"));
  deviceId = "local-device";
  for (const supplied of [{ nodeId: deviceId }, { peerId: peer }]) {
    expect(await host.json(request, { controller: { ...controller, ...supplied } })).toMatchObject(
      error("invalid_request"),
    );
    expect(await host.json(request, { controller, ...supplied })).toMatchObject(
      error("invalid_request"),
    );
  }
  expect(mock.discover).not.toHaveBeenCalled();
  expect(mock.launch).not.toHaveBeenCalled();
  mock.launch.mockRejectedValue(new ComputerUseError("invalid_certificate"));
  expect(await host.json(request, { controller }, other)).toMatchObject(
    error("invalid_certificate"),
  );
  expect(mock.launch.mock.calls[0][0].controller).toMatchObject({
    ...controller,
    nodeId: deviceId,
    peerId: other,
  });
});

it("limits helper launches per peer across pre-challenge failures without holding active slots", async () => {
  rs.useFakeTimers();
  cleanups.push(() => rs.useRealTimers());
  const host = new ComputerUseHost({ now: Date.now, deviceId: () => "target-node" });
  cleanups.push(() => host.disconnect());
  const request = "computer.request_access";
  const controller = {
    publicKey: "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=",
    certificateChain: ["AAAA"],
  };
  mock.launch.mockRejectedValue(new ComputerUseError("invalid_certificate"));
  for (let index = 0; index < 64; index++) {
    if (index === 1) await rs.advanceTimersByTimeAsync(1);
    expect(await runHost(host, request, { controller })).toMatchObject(
      error("invalid_certificate"),
    );
    expect(mock.launch.mock.lastCall![0].signal.aborted).toBe(true);
  }
  await rs.advanceTimersByTimeAsync(600_000 - 2);
  for (const args of [{ controller }, {}]) {
    expect(await runHost(host, request, args)).toMatchObject(error("busy"));
  }
  expect(mock.launch).toHaveBeenCalledTimes(64);
  expect(await runHost(host, "computer.status")).toMatchObject({ result: { status: "idle" } });

  mock.launch.mockImplementation(() => new Promise(() => {}));
  const others = Array.from({ length: 8 }, () => randomUUID());
  for (const id of others) {
    expect(await runHost(host, request, {}, id)).toMatchObject({
      result: { status: "pending_consent" },
    });
  }
  await runHost(host, "computer.cancel", {}, others[0]);
  await rs.advanceTimersByTimeAsync(1);
  mock.launch.mockRejectedValue(new ComputerUseError("invalid_certificate"));
  expect(await runHost(host, request, { controller })).toMatchObject(error("invalid_certificate"));
  expect(await runHost(host, request, { controller })).toMatchObject(error("busy"));
  expect(mock.launch).toHaveBeenCalledTimes(64 + others.length + 1);
});

it("reports an unstaged bundled helper before opt-in without discovering or probing it", async () => {
  const ensureHelper = rs.fn(async () => true);
  const probePermissions = rs.fn(async () => true);
  mock.installed.mockReturnValue(undefined);
  const host = new ComputerUseHost({ ensureHelper, helperAvailable: () => true, probePermissions });
  expect(await host.info(peer)).toMatchObject({
    capability: { state: "not_set_up", optedIn: false },
    actions: expect.arrayContaining(["computer.request_access", "computer.windows"]),
  });
  await settle();
  expect(mock.discover).not.toHaveBeenCalled();
  expect(ensureHelper).not.toHaveBeenCalled();
  expect(probePermissions).not.toHaveBeenCalled();
  expect(mock.launch).not.toHaveBeenCalled();
});

it("bounds cold status while the permission probe is pending and coalesces refreshes", async () => {
  let complete!: (granted: boolean) => void;
  const probePermissions = rs.fn(
    () =>
      new Promise<boolean>((resolve) => {
        complete = resolve;
      }),
  );
  optIn.setComputerUseOptIn(true, { path: mock.path });
  const host = new ComputerUseHost({ probePermissions, coldProbeWaitMs: 10 });
  cleanups.push(() => host.disconnect());
  const info = () => host.info(peer).then(({ capability }) => capability.state);
  expect(
    await Promise.race([Promise.all([info(), info()]), delay(500, "timeout", { ref: false })]),
  ).toEqual(["needs_permission", "needs_permission"]);
  expect(mock.discover).toHaveBeenCalledTimes(1);
  expect(probePermissions).toHaveBeenCalledTimes(1);
  complete(true);
  await settle();
  expect(await info()).toBe("on");
});

it("returns stale permission status while revalidating and preserves it across reconnection", async () => {
  let now = 0;
  let complete!: (granted: boolean) => void;
  const revalidation = new Promise<boolean>((resolve) => {
    complete = resolve;
  });
  const probePermissions = rs.fn(async () => true);
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const host = new ComputerUseHost({ probePermissions, now: () => now });
  cleanups.push(() => host.disconnect());
  await authorizeHost(host);
  const info = () => host.info(peer).then(({ capability }) => capability.state);
  expect(await info()).toBe("on");
  probePermissions.mockReturnValueOnce(revalidation);
  now += 30_001;
  expect(await Promise.race([info(), delay(100, "timeout", { ref: false })])).toBe("on");
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(2);
  host.disconnect();
  expect(helper.close).toHaveBeenCalledTimes(1);
  expect(await Promise.race([info(), delay(100, "timeout", { ref: false })])).toBe("on");
  expect(probePermissions).toHaveBeenCalledTimes(2);
  complete(false);
  await settle();
  expect(await info()).toBe("needs_permission");
});

it("clears stale permission status when helper discovery fails signature verification", async () => {
  let now = 0;
  optIn.setComputerUseOptIn(true, { path: mock.path });
  const probePermissions = rs.fn(async () => true);
  const host = new ComputerUseHost({ probePermissions, now: () => now });
  const info = () => host.info(peer).then(({ capability }) => capability.state);
  expect(await info()).toBe("on");
  now += 30_001;
  mock.discover.mockRejectedValueOnce(new ComputerUseError("invalid_helper_bundle"));
  expect(await info()).toBe("on");
  await settle();
  expect(await info()).toBe("needs_permission");
  expect(probePermissions).toHaveBeenCalledTimes(1);
});

it("does not schedule a permission probe when opt-out wins during discovery", async () => {
  let finish!: (path: string) => void;
  mock.discover.mockReturnValueOnce(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  const probePermissions = rs.fn(async () => true);
  optIn.setComputerUseOptIn(true, { path: mock.path });
  const host = new ComputerUseHost({ probePermissions });
  const info = host.info(peer);
  await settle();
  expect(mock.discover).toHaveBeenCalledTimes(1);
  optIn.setComputerUseOptIn(false, { path: mock.path });
  finish("/fake/Rome Computer Use.app");
  expect((await info).capability).toMatchObject({
    state: "not_set_up",
    optedIn: false,
  });
  expect(probePermissions).not.toHaveBeenCalled();
});

it("preserves an opt-out that arrives during a permission probe", async () => {
  let complete!: (granted: boolean) => void;
  const probePermissions = rs.fn(
    () =>
      new Promise<boolean>((resolve) => {
        complete = resolve;
      }),
  );
  const host = new ComputerUseHost({ probePermissions });
  cleanups.push(() => host.disconnect());
  optIn.setComputerUseOptIn(true, { path: mock.path });
  const info = host.info(peer);
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(1);
  const disabled = optIn.setComputerUseOptIn(false, { path: mock.path, source: "manual" });
  complete(true);
  expect((await info).capability.state).toBe("not_set_up");
  expect(optIn.readComputerUseOptIn({ path: mock.path })).toEqual(disabled);
});

it("retains the last definite permission state when a background probe times out", async () => {
  let now = 0;
  const probePermissions = rs.fn(async () => true);
  optIn.setComputerUseOptIn(true, { path: mock.path });
  const host = new ComputerUseHost({ probePermissions, now: () => now });
  cleanups.push(() => host.disconnect());
  await expect.poll(async () => (await host.info(peer)).capability.state).toBe("on");
  now += 30_001;
  probePermissions.mockRejectedValueOnce(new ComputerUseError("request_timeout"));
  expect((await host.info(peer)).capability.state).toBe("on");
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(2);
  expect((await host.info(peer)).capability.state).toBe("on");
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(2);
});

it.each([
  new DOMException("Codesign was aborted", "AbortError"),
  new DOMException("Codesign timed out", "TimeoutError"),
  Object.assign(new Error("Codesign timed out"), { code: "ETIMEDOUT" }),
])("retains granted permissions after interrupted signature verification (%s)", async (failure) => {
  const root = await mkdtemp(join(tmpdir(), "rome-cu-discovery-timeout-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const app = discovery.stagedHelperPath(root);
  const binary = join(app, "Contents", "MacOS", "RomeComputerUse");
  await mkdir(join(app, "Contents", "MacOS"), { recursive: true });
  await writeFile(binary, "binary", { mode: 0o700 });
  mock.codesign
    .mockReset()
    .mockImplementation(
      (_command: string, _args: string[], _options: unknown, done: (error: Error) => void) =>
        done(failure),
    );
  mock.discover.mockImplementation((options) =>
    discovery.discoverHelper({ ...options, platform: "darwin" }),
  );
  const ensureHelper = rs.fn(async () => true);
  const probe = rs.fn(async () => true);
  let now = 0;
  const permissionCache = createHelperPermissionCache({ probe, now: () => now });
  const host = new ComputerUseHost({
    bundledAppPath: app,
    strictBundledAppPath: true,
    ensureHelper,
    permissionCache,
    now: () => now,
  });
  cleanups.push(() => host.disconnect());
  optIn.setComputerUseOptIn(true, { path: mock.path });
  await expect(permissionCache.check(app)).resolves.toBe(true);
  const cached = permissionCache.peek(app);
  now += 30_001;
  expect((await host.info(peer)).capability.state).toBe("on");
  await settle();
  expect(mock.codesign).toHaveBeenCalledTimes(1);
  expect(ensureHelper.mock.calls).toEqual([[]]);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(permissionCache.peek(app)).toBe(cached);
  expect((await host.info(peer)).capability.state).toBe("on");
});

it.each([
  "authorized",
  "consent_denied",
  "consent_expired",
] as const)("records the first remote opt-in only after approval (%s)", async (outcome) => {
  let resolve!: (bridge: ReturnType<typeof fakeHelper>) => void;
  let reject!: (reason: Error) => void;
  mock.launch.mockReturnValueOnce(
    new Promise((accept, refuse) => {
      resolve = accept;
      reject = refuse;
    }),
  );
  const f = executor();
  expect(optIn.readComputerUseOptIn({ path: mock.path }).version).toBeUndefined();
  const requested = await f.json("computer.request_access");
  expect(requested).toMatchObject({ result: { status: "pending_consent" } });
  expect(mock.discover).toHaveBeenCalledTimes(1);
  expect(mock.launch).toHaveBeenCalledTimes(1);
  expect(existsSync(mock.path)).toBe(false);
  if (outcome === "authorized") resolve(fakeHelper("session"));
  else reject(new ComputerUseError(outcome));
  await settle();
  expect(await f.json("computer.status", { requestId: requested?.result.requestId })).toMatchObject(
    { result: { status: outcome } },
  );
  if (outcome === "authorized") {
    expect(optIn.readComputerUseOptIn({ path: mock.path })).toMatchObject({
      version: 1,
      optedIn: true,
      source: "request_access",
    });
  } else {
    expect(existsSync(mock.path)).toBe(false);
  }
});

it("keeps an approved session usable when the opt-in write fails", async () => {
  const setOptedIn = rs.fn(() => {
    throw new Error("Unwritable opt-in directory");
  });
  mock.launch.mockResolvedValue(fakeHelper());
  const host = new ComputerUseHost({ setOptedIn });
  cleanups.push(() => host.disconnect());
  await authorizeHost(host);
  expect(setOptedIn).toHaveBeenCalledExactlyOnceWith(true, "request_access");
  expect(await runHost(host, "computer.windows")).toMatchObject({ ok: true });
  expect(existsSync(mock.path)).toBe(false);
});

it("preserves the original opt-in timestamp and source after another approval", async () => {
  const original = optIn.setComputerUseOptIn(true, {
    path: mock.path,
    source: "setup",
    now: () => 0,
  });
  mock.launch.mockResolvedValue(fakeHelper());
  const host = new ComputerUseHost();
  cleanups.push(() => host.disconnect());
  await authorizeHost(host);
  expect(optIn.readComputerUseOptIn({ path: mock.path })).toEqual(original);
});

it.each([
  {},
  { controller: { publicKey: "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=" } },
])("rejects remote requests before helper discovery after explicit opt-out (%j)", async (args) => {
  const disabled = optIn.setComputerUseOptIn(false, { path: mock.path });
  const host = new ComputerUseHost();
  cleanups.push(() => host.disconnect());
  expect(await runHost(host, "computer.request_access", args)).toMatchObject(
    error("consent_denied"),
  );
  expect(mock.discover).not.toHaveBeenCalled();
  expect(mock.launch).not.toHaveBeenCalled();
  expect(optIn.readComputerUseOptIn({ path: mock.path })).toEqual(disabled);
});

it("keeps a confirmed stopped session off when explicit opt-out rejects restart", async () => {
  optIn.setComputerUseOptIn(true, { path: mock.path, source: "setup" });
  const host = new ComputerUseHost();
  cleanups.push(() => host.disconnect());
  const helper = fakeHelper("session");
  helper.cancel.mockResolvedValueOnce({ stop: "stop_confirmed", reason: "cancelled" });
  mock.launch.mockResolvedValueOnce(helper);
  await authorizeHost(host);
  expect(await runHost(host, "computer.cancel")).toMatchObject({
    ok: true,
    result: { stop: "stop_confirmed" },
  });
  expect((await host.info(peer)).capability.state).toBe("off");
  optIn.setComputerUseOptIn(false, { path: mock.path, source: "manual" });
  expect(await runHost(host, "computer.request_access", {})).toMatchObject(error("consent_denied"));
  expect((await host.info(peer)).capability.state).toBe("off");
  expect(mock.launch).toHaveBeenCalledTimes(1);
});

it("denies an existing persistent grant if opt-out wins during the handshake", async () => {
  let finish!: (helper: ReturnType<typeof fakeHelper>) => void;
  const helper = fakeHelper("persistent");
  mock.launch.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const host = new ComputerUseHost();
  cleanups.push(() => host.disconnect());
  const request = await runHost(host, "computer.request_access");
  expect(request).toMatchObject({ result: { status: "pending_consent" } });
  if (!request.ok) throw new Error(request.error.code);
  const { requestId } = request.result as { requestId: string };
  expect(mock.launch).toHaveBeenCalledTimes(1);
  const disabled = optIn.setComputerUseOptIn(false, { path: mock.path, source: "manual" });
  finish(helper);
  await expect
    .poll(() => runHost(host, "computer.status", { requestId }))
    .toMatchObject({ result: { status: "consent_denied" } });
  expect(helper.close).toHaveBeenCalledTimes(1);
  expect(helper.accessStatus).not.toHaveBeenCalled();
  expect(await runHost(host, "computer.windows")).toMatchObject(error("consent_required"));
  expect(optIn.readComputerUseOptIn({ path: mock.path })).toEqual(disabled);
});

it("migrates a persistent grant when no opt-in file exists", async () => {
  mock.launch.mockResolvedValue(fakeHelper("persistent"));
  const host = new ComputerUseHost();
  cleanups.push(() => host.disconnect());
  expect(existsSync(mock.path)).toBe(false);
  await authorizeHost(host);
  expect(optIn.readComputerUseOptIn({ path: mock.path })).toMatchObject({
    optedIn: true,
    source: "existing_grant",
  });
});

it("skips launch when opt-out wins during remote access discovery", async () => {
  mock.discover.mockImplementationOnce(async () => {
    optIn.setComputerUseOptIn(false, { path: mock.path });
    return "/fake/Rome Computer Use.app";
  });
  const host = new ComputerUseHost();
  cleanups.push(() => host.disconnect());
  expect(await runHost(host, "computer.request_access")).toMatchObject(error("consent_denied"));
  expect(mock.discover).toHaveBeenCalledTimes(1);
  expect(mock.launch).not.toHaveBeenCalled();
});

it.each(["linux", "win32"] as const)("skips startup migration on %s", (platform) => {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  const hasComputerUseGrant = rs.fn(() => true);
  try {
    Object.defineProperty(process, "platform", { value: platform });
    executor({ ...noAudit, hasComputerUseGrant });
    expect(hasComputerUseGrant).not.toHaveBeenCalled();
    expect(existsSync(mock.path)).toBe(false);
  } finally {
    Object.defineProperty(process, "platform", original);
  }
});

it.skipIf(process.platform !== "darwin")(
  "migrates only completed successful window-control requests and honors an explicit opt-out",
  async () => {
    const audit = await AuditStore.open({
      path: join(mock.path, "../../audit.db"),
      entry: "cli",
      hint: "",
    });
    cleanups.push(() => audit.close());
    const incomplete = await audit.start("computer.observe", {});
    expect(incomplete).toBeGreaterThan(0);
    const refused = await audit.start("computer.windows", {});
    audit.end(refused!, "computer.windows", "error", {});
    expect(audit.hasComputerUseGrant()).toBe(false);
    expect(await executor(audit).json("system.info")).toMatchObject({
      result: { capabilities: [{ state: "not_set_up", optedIn: false }] },
    });

    audit.end(incomplete!, "computer.observe", "ok", {});
    await audit.start("system.info", {});
    expect(audit.hasComputerUseGrant()).toBe(true);
    expect(await executor(audit).json("system.info")).toMatchObject({
      result: { capabilities: [{ optedIn: true }] },
    });
    expect(optIn.readComputerUseOptIn({ path: mock.path })).toMatchObject({
      source: "existing_grant",
    });
    optIn.setComputerUseOptIn(false, { path: mock.path, source: "manual" });
    expect(await executor(audit).json("system.info")).toMatchObject({
      result: { capabilities: [{ state: "not_set_up", optedIn: false }] },
    });
    expect(optIn.readComputerUseOptIn({ path: mock.path })).toMatchObject({ source: "manual" });
  },
);

const scopeA = { scopeId: "__legacy__", chatName: "Planning", instanceName: "Home" };
const scopeB = { scopeId: "chat-b", chatName: "Planning", instanceName: "Home" };
const busy = { type: "response", ok: true, result: { status: "busy" } };
const notFound = { type: "response", ok: true, result: { status: "not_found" } };

function scopedHelper() {
  const helper = Object.assign(fakeHelper(), { scopedConsent: true });
  helper.accessStatus.mockImplementation((afterRevision) =>
    afterRevision === undefined ? Promise.resolve(helper.initialAccess) : new Promise(() => {}),
  );
  let allow!: (approved: typeof helper) => void;
  mock.launch.mockImplementationOnce((options: Parameters<typeof ComputerUseBridge.launch>[0]) => {
    options.onScopedConsent?.();
    return new Promise<typeof helper>((resolve) => {
      allow = resolve;
    });
  });
  return { helper, allow: () => allow(helper) };
}

it("rejects malformed scopes before reserving or launching a helper", async () => {
  const f = executor();
  for (const scope of [
    null,
    [],
    {},
    { scopeId: "  " },
    { scopeId: "x".repeat(257) },
    { scopeId: "a", instanceId: 1 },
    { scopeId: "a", chatName: "語".repeat(86) },
    { scopeId: "a", instanceName: null },
    { scopeId: "a", extra: true },
  ]) {
    expect(await f.json("computer.request_access", { scope })).toMatchObject(
      error("invalid_request"),
    );
  }
  expect(mock.discover).not.toHaveBeenCalled();
  expect(mock.launch).not.toHaveBeenCalled();
});

it("isolates pending requests, one-time redemption, window operations and PNG frames by peer and scope", async () => {
  const root = await mkdtemp(join(tmpdir(), "rome-scoped-audit-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const audit = await AuditStore.open({ path: join(root, "audit.db"), entry: "cli", hint: "" });
  cleanups.push(() => audit.close());
  const { helper, allow } = scopedHelper();
  const f = executor(audit);
  const { capabilities } = (await f.json("system.info"))!.result as unknown as {
    capabilities: { id: string; connectionId: string }[];
  };
  const connectionId = capabilities.find((c) => c.id === "computer_use")!.connectionId;
  const opening = f.json("computer.request_access", { scope: scopeA });
  expect(await f.json("computer.request_access", { scope: scopeA })).toEqual(busy);
  const { requestId, requestToken, status } = (await opening)!.result;
  expect(status).toBe("pending_consent");
  expect(requestToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(mock.launch).toHaveBeenCalledWith(
    expect.objectContaining({ scope: scopeA, consentMode: "session_only" }),
  );
  const poll = { scope: scopeA, requestId, requestToken };
  expect(await f.json("computer.status", poll)).toMatchObject({
    result: { status: "pending_consent" },
  });
  for (const args of [
    { scope: scopeA },
    { scope: scopeA, requestToken },
    { scope: scopeA, requestId },
    { ...poll, requestId: randomUUID() },
    { ...poll, requestToken: "x".repeat(43) },
    { ...poll, scope: scopeB },
  ]) {
    expect(await f.json("computer.status", args)).toEqual(notFound);
  }
  expect(await f.json("computer.status", poll, other)).toEqual(notFound);
  expect(await f.json("computer.status")).toMatchObject({ result: { status: "idle" } });
  expect(await f.json("computer.status", { requestId })).toMatchObject({
    result: { status: "not_found" },
  });
  expect(await f.json("computer.cancel")).toMatchObject({ result: confirmed });
  expect(await f.json("computer.cancel", { ...poll, scope: scopeB })).toMatchObject(
    error("not_found"),
  );
  for (const args of [{ scope: scopeA }, { scope: scopeB }, {}])
    expect(await f.json("computer.request_access", args)).toEqual(busy);
  allow();
  await settle();
  const replies = await Promise.all([
    f.json("computer.status", poll),
    f.json("computer.status", poll),
  ]);
  const grants = replies.flatMap((reply) => reply!.result.grantToken ?? []);
  expect(grants).toHaveLength(1);
  const [grantToken] = grants;
  expect(grantToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(grantToken).not.toBe(requestToken);
  const grant = { scope: scopeA, grantToken };
  expect(await f.json("computer.status", { ...grant, requestId })).toMatchObject({
    result: { status: "authorized", expiresAt: expect.any(Number) },
  });
  expect((await f.json("computer.status", poll))!.result).not.toHaveProperty("grantToken");
  expect((await f.json("computer.status", { ...grant, requestId }))!.result).not.toHaveProperty(
    "grantToken",
  );
  for (const args of [{ scope: scopeA }, { scope: scopeB }, {}])
    expect(await f.json("computer.request_access", args)).toEqual(busy);
  expect(await f.json("computer.scoped.windows", { ...grant, connectionId })).toMatchObject({
    result: { windows: [window] },
  });
  expect(audit.hasComputerUseGrant()).toBe(true);
  expect(audit.list({ action: "computer.windows" })).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: "computer.windows",
        end: expect.objectContaining({ action: "computer.windows", outcome: "ok" }),
      }),
    ]),
  );
  expect(await f.json("computer.windows", grant)).toMatchObject({ result: { windows: [window] } });
  const binding = (await f.json("computer.bind", { ...grant, window: 1 }))!.result.binding;
  const operations = [
    ["windows", {}],
    ["bind", { window: 2 }],
    ["observe", { binding }],
    ["act", input(binding)],
    ["unbind", { binding }],
  ] as const;
  for (const [name, params] of operations) {
    for (const invalid of [
      poll,
      { ...grant, scope: scopeB },
      { scope: scopeA },
      { ...grant, grantToken: requestToken },
    ]) {
      expect(await f.json("computer." + name, { ...params, ...invalid })).toMatchObject(
        error("not_found"),
      );
    }
    expect(await f.json("computer." + name, { ...params, ...grant }, other)).toMatchObject(
      error("not_found"),
    );
    expect((await f.json("computer." + name, params))!.ok).toBe(false);
  }
  for (const invalid of [poll, { ...grant, scope: scopeB }, {}]) {
    const shot = await f.binary("computer.observe", { ...invalid, binding, screenshot: true });
    expect(shot.response).toMatchObject({ ok: false });
    expect(shot.body.byteLength).toBe(0);
  }
  expect(helper.observe).not.toHaveBeenCalled();
  expect(await f.binary("computer.observe", { ...grant, binding, screenshot: true })).toMatchObject(
    { body: png, response: { result: { binding } } },
  );
  expect(await f.json("computer.observe", { ...grant, binding })).toMatchObject({
    result: { tree },
  });
  expect(await f.json("computer.act", { ...grant, ...input(binding) })).toMatchObject({
    result: { dispatched: true },
  });
  expect(await f.json("computer.unbind", { ...grant, binding })).toMatchObject({
    result: { released: true },
  });
  for (const creds of [
    { ...grant, scope: scopeB },
    { ...grant, grantToken: "bad" },
  ]) {
    expect(await f.json("computer.cancel", creds)).toMatchObject(error("not_found"));
  }
  expect(helper.cancel).not.toHaveBeenCalled();
  helper.cancel.mockResolvedValueOnce(confirmed);
  expect(await f.json("computer.cancel", grant)).toMatchObject({ result: confirmed });
  expect(await f.json("computer.status", poll)).toMatchObject({ result: { status: "cancelled" } });
  expect(await f.json("computer.status", { ...poll, scope: scopeB })).toEqual(notFound);
  const log = JSON.stringify(audit.list({ limit: 100 }));
  for (const secret of [requestToken, grantToken!, scopeA.chatName])
    expect(log).not.toContain(secret);
  expect(log).toContain('"operation":"type_text"');
});

it("discards late Allow after scoped cancellation and keeps replaced requests private", async () => {
  const { helper, allow } = scopedHelper();
  const f = executor();
  const { requestId, requestToken } = (await f.json("computer.request_access", { scope: scopeA }))!
    .result;
  const credentials = { scope: scopeA, requestToken, requestId };
  expect(await f.json("computer.cancel", credentials)).toMatchObject({ result: confirmed });
  const next = scopedHelper();
  const later = (await f.json("computer.request_access", { scope: scopeB }))!.result;
  allow();
  next.allow();
  await settle();
  expect(helper.close).toHaveBeenCalled();
  expect(await f.json("computer.status", credentials)).toMatchObject({
    result: { status: "cancelled" },
  });
  expect((await f.json("computer.status", credentials))!.result).not.toHaveProperty("grantToken");
  expect(await f.json("computer.status", { ...credentials, scope: scopeB })).toEqual(notFound);
  expect(await f.json("computer.cancel", credentials)).toMatchObject(error("not_found"));
  expect(
    await f.json("computer.status", {
      scope: scopeB,
      requestId: later.requestId,
      requestToken: later.requestToken,
    }),
  ).toMatchObject({ result: { status: "authorized", grantToken: expect.any(String) } });
});

it("reopens the scoped permission guide with either credential without issuing tokens", async () => {
  const f = executor();
  const { helper, allow } = scopedHelper();
  const { requestId, requestToken } = (await f.json("computer.request_access", { scope: scopeA }))!
    .result;
  const poll = { scope: scopeA, requestId, requestToken };
  allow();
  await settle();
  const reopened = (await f.json("computer.request_access", poll))!.result;
  expect(reopened).toMatchObject({ requestId, status: "authorized" });
  expect(reopened).not.toHaveProperty("requestToken");
  expect(reopened).not.toHaveProperty("grantToken");
  expect(helper.openPermissionGuide).toHaveBeenCalledTimes(1);

  const { grantToken } = (await f.json("computer.status", poll))!.result;
  expect(grantToken).toEqual(expect.any(String));
  const grant = { scope: scopeA, grantToken };
  for (const invalid of [
    { ...poll, scope: scopeB },
    { ...grant, scope: scopeB },
    { ...poll, requestId: randomUUID() },
    { ...poll, requestToken: "x".repeat(43) },
    { ...grant, grantToken: "x".repeat(43) },
  ])
    expect(await f.json("computer.request_access", invalid)).toEqual(busy);
  expect(await f.json("computer.request_access", poll, other)).toEqual(busy);
  expect(helper.openPermissionGuide).toHaveBeenCalledTimes(1);

  const missing = {
    status: "needs_system_permission",
    missing: ["accessibility"],
    revision: 2,
    guideOpened: true,
  } satisfies Results["access_status"];
  helper.openPermissionGuide.mockResolvedValueOnce(missing);
  const downgraded = (await f.json("computer.request_access", grant))!.result;
  expect(downgraded).toMatchObject({ requestId, status: missing.status, missing: missing.missing });
  expect(downgraded).not.toHaveProperty("requestToken");
  expect(downgraded).not.toHaveProperty("grantToken");
  helper.openPermissionGuide.mockResolvedValueOnce(missing);
  expect(await f.json("computer.request_access", poll)).toMatchObject({
    result: { requestId, status: missing.status },
  });
  expect(helper.openPermissionGuide).toHaveBeenCalledTimes(3);
  expect(mock.launch).toHaveBeenCalledTimes(1);
  helper.cancel.mockResolvedValueOnce(confirmed);
  expect(await f.json("computer.cancel", poll)).toMatchObject({ result: confirmed });
  scopedHelper();
  expect(await f.json("computer.request_access", { scope: scopeA })).toMatchObject({
    result: { status: "pending_consent" },
  });
  expect(await f.json("computer.windows", grant)).toMatchObject(error("not_found"));
});

it.each([
  ["cancel", "requestToken"],
  ["cancel", "grantToken"],
  ["menu stop", "requestToken"],
  ["menu stop", "grantToken"],
  ["lease expiry", "requestToken"],
] as const)("returns the retained outcome after %s with a %s without opening the guide", async (end, credential) => {
  rs.useFakeTimers();
  cleanups.push(() => rs.useRealTimers());
  const f = executor();
  const { helper, allow } = scopedHelper();
  const { requestId, requestToken } = (await f.json("computer.request_access", { scope: scopeA }))!
    .result;
  const poll = { scope: scopeA, requestId, requestToken };
  allow();
  await rs.advanceTimersByTimeAsync(0);
  const { grantToken } = (await f.json("computer.status", poll))!.result;
  expect(grantToken).toEqual(expect.any(String));
  const grant = { scope: scopeA, grantToken };

  if (end === "cancel") {
    helper.cancel.mockResolvedValueOnce(confirmed);
    expect(await f.json("computer.cancel", poll)).toMatchObject({ result: confirmed });
  } else if (end === "menu stop") {
    helper.close(new ComputerUseError("session_stopped"));
  } else {
    await rs.advanceTimersByTimeAsync(300_000);
    expect(await f.json("computer.status", { ...grant, requestId })).toEqual(notFound);
    expect(await f.json("computer.request_access", grant)).toEqual(busy);
  }
  expect(helper.closed).toBe(true);

  const reopen = credential === "grantToken" ? grant : poll;
  const status = await f.json("computer.status", { ...reopen, requestId });
  expect(status).toMatchObject({ result: { status: "cancelled", requestId } });
  expect(
    await f.json("computer.request_access", { ...reopen, [credential]: "x".repeat(43) }),
  ).toEqual(busy);
  expect(await f.json("computer.request_access", { ...reopen, scope: scopeB })).toEqual(busy);
  expect(await f.json("computer.request_access", reopen, other)).toEqual(busy);
  const reply = await f.json("computer.request_access", reopen);
  expect(reply).toEqual(status);
  expect(reply!.result).not.toHaveProperty("requestToken");
  expect(reply!.result).not.toHaveProperty("grantToken");
  expect(helper.openPermissionGuide).not.toHaveBeenCalled();
  expect(mock.launch).toHaveBeenCalledTimes(1);
});

it("rejects malformed permission guide arguments before launching a helper", async () => {
  const f = executor();
  const requestId = randomUUID();
  const token = "x".repeat(43);
  for (const args of [
    { requestId },
    { requestToken: token },
    { requestId: 1, requestToken: token },
    { requestId, requestToken: null },
    { grantToken: 7 },
    { grantToken: token, requestId },
    { grantToken: token, requestId, requestToken: token },
    { grantToken: token, extra: true },
    {
      grantToken: token,
      controller: { publicKey: "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=" },
    },
  ])
    expect(await f.json("computer.request_access", { scope: scopeA, ...args })).toMatchObject(
      error("invalid_request"),
    );
  expect(mock.launch).not.toHaveBeenCalled();
});

it("returns cancelled when reopening the guide discovers permission loss before redemption", async () => {
  const f = executor();
  const { helper, allow } = scopedHelper();
  const { requestId, requestToken } = (await f.json("computer.request_access", { scope: scopeA }))!
    .result;
  const poll = { scope: scopeA, requestId, requestToken };
  allow();
  await settle();
  helper.openPermissionGuide.mockResolvedValueOnce({
    status: "needs_system_permission",
    revision: 2,
    missing: ["accessibility"],
    guideOpened: true,
  });
  const reply = await f.json("computer.request_access", poll);
  expect(reply).toMatchObject({ result: { requestId, status: "cancelled" } });
  expect(reply!.result).not.toHaveProperty("grantToken");
  expect(reply!.result).not.toHaveProperty("requestToken");
  expect(await f.json("computer.status", poll)).toEqual(reply);
  expect(helper.closed).toBe(true);
});

it.each([
  undefined,
  scopeA,
])("cancels a launch in the target namespace during audit after a scoped stop (%j)", async (scope) => {
  const audit = { ...noAudit, start: rs.fn(noAudit.start) };
  const f = executor(audit);
  scopedHelper();
  const { requestId, requestToken } = (await f.json("computer.request_access", { scope: scopeA }))!
    .result;
  const credentials = { scope: scopeA, requestId, requestToken };
  expect(await f.json("computer.cancel", credentials)).toMatchObject({ result: confirmed });

  const auditWrite = pendingReply<number>();
  audit.start.mockReturnValueOnce(auditWrite.promise);
  mock.launch.mockResolvedValueOnce(fakeHelper());
  const opening = f.json("computer.request_access", scope && { scope });
  expect(await f.json("computer.cancel", scope && credentials)).toMatchObject({
    result: confirmed,
  });
  auditWrite.resolve(2);
  const reply = await opening;
  expect(mock.launch).toHaveBeenCalledTimes(1);
  expect(reply).toMatchObject(error("session_stopped"));
  expect(await f.json("computer.status")).toMatchObject({ result: { status: "idle" } });
});

it("reserves a scoped restart while its audit write is pending", async () => {
  rs.useFakeTimers();
  cleanups.push(() => rs.useRealTimers());
  const audit = { ...noAudit, start: rs.fn(noAudit.start) };
  const f = executor(audit);
  expect(await f.json("computer.cancel")).toMatchObject({ result: confirmed });
  const auditWrite = pendingReply<number>();
  audit.start.mockReturnValueOnce(auditWrite.promise);
  scopedHelper();
  const opening = f.json("computer.request_access", { scope: scopeA });
  try {
    await rs.advanceTimersByTimeAsync(300_000);
    for (const args of [{ scope: scopeA }, { scope: scopeB }, {}])
      expect(await f.json("computer.request_access", args)).toEqual(busy);
    expect(await f.json("computer.cancel", { scope: scopeA })).toMatchObject(error("not_found"));
    expect(mock.launch).not.toHaveBeenCalled();
  } finally {
    auditWrite.resolve(1);
  }
  expect(await opening).toMatchObject({ result: { status: "pending_consent" } });
});

it.each([
  [scopeA, scopeB],
  [undefined, scopeB],
  [scopeA, undefined],
] as const)("ignores a stopped session's cancel retry during another namespace's audit (%j → %j)", async (from, to) => {
  const f = executor();
  const first = scopedHelper();
  const { requestId, requestToken } = (await f.json(
    "computer.request_access",
    from && { scope: from },
  ))!.result;
  first.allow();
  await settle();
  const grantToken =
    from &&
    (await f.json("computer.status", { scope: from, requestId, requestToken }))!.result.grantToken;
  const stop = from && { scope: from, grantToken };
  first.helper.cancel.mockResolvedValue(confirmed);
  expect(await f.json("computer.cancel", stop)).toMatchObject({ result: confirmed });

  const next = scopedHelper();
  const opening = f.json("computer.request_access", to && { scope: to });
  const retry = f.json("computer.cancel", from && { scope: from, requestId, requestToken });
  expect(mock.launch).toHaveBeenCalledTimes(1);
  expect(await retry).toMatchObject({ result: confirmed });
  const reply = await opening;
  expect(reply).toMatchObject({ result: { status: "pending_consent" } });
  next.allow();
  await settle();
  const credentials = to && {
    scope: to,
    requestId: reply!.result.requestId,
    requestToken: reply!.result.requestToken,
  };
  expect(await f.json("computer.status", credentials)).toMatchObject({
    result: { status: "authorized" },
  });
});

it.each([
  "pending_consent",
  "needs_system_permission",
] as const)("seals a request token cancel received in %s before the host processes approval", async (phase) => {
  const f = executor();
  const { helper, allow } = scopedHelper();
  const permission = pendingAccess();
  const { requestId, requestToken } = (await f.json("computer.request_access", { scope: scopeA }))!
    .result;
  const poll = { scope: scopeA, requestId, requestToken };
  if (phase === "needs_system_permission") {
    helper.initialAccess = {
      status: phase,
      revision: 1,
      missing: ["accessibility"],
      guideOpened: true,
    };
    helper.accessStatus.mockReturnValueOnce(permission.promise);
    allow();
    await settle();
  }
  expect(await f.json("computer.status", poll)).toMatchObject({ result: { status: phase } });
  if (phase === "pending_consent") allow();
  else permission.resolve({ status: "authorized", revision: 2 });
  expect(await f.json("computer.cancel", poll)).toMatchObject({ result: confirmed });
  await settle();
  expect(helper.closed).toBe(true);
  const terminal = (await f.json("computer.status", poll))!.result;
  expect(terminal.status).toBe("cancelled");
  expect(terminal).not.toHaveProperty("grantToken");
});

it("keeps a legacy session private from scoped operations and scoped cancellation", async () => {
  mock.launch.mockResolvedValue(fakeHelper());
  const f = executor();
  const binding = await f.bind();
  const { requestId } = (await f.json("computer.status"))!.result;
  const scoped = { scope: scopeA, requestId, grantToken: "x".repeat(43) };
  expect(await f.json("computer.request_access", { scope: scopeA })).toEqual(busy);
  expect(await f.json("computer.status", scoped)).toEqual(notFound);
  for (const name of ["windows", "bind", "observe", "act", "unbind", "cancel"]) {
    expect(await f.json("computer." + name, { ...input(binding), ...scoped })).toMatchObject(
      error("not_found"),
    );
  }
  expect(await f.json("computer.windows")).toMatchObject({ ok: true });
});

it("requires a scoped helper and advertises the host protocol without probing TCC before opt-in", async () => {
  const f = executor();
  expect(await f.json("system.info")).toMatchObject({ result: { computerUseScopeVersion: 1 } });
  expect(mock.discover).not.toHaveBeenCalled();
  optIn.setComputerUseOptIn(false, { path: mock.path });
  expect((await f.json("system.info"))!.result).not.toHaveProperty("computerUseScopeVersion");
  expect(await f.json("computer.request_access", { scope: scopeA })).toMatchObject(
    error("consent_denied"),
  );
  expect(mock.discover).not.toHaveBeenCalled();
  optIn.setComputerUseOptIn(true, { path: mock.path });
  mock.installed.mockReturnValue(undefined);
  expect((await f.json("system.info"))!.result).not.toHaveProperty("computerUseScopeVersion");
  mock.launch.mockResolvedValue(fakeHelper());
  expect(await f.json("computer.request_access", { scope: scopeA })).toMatchObject(
    error("upgrade_required"),
  );
  expect(mock.launch).toHaveBeenCalledTimes(1);
  expect(await f.json("computer.status", { scope: scopeA })).toEqual(notFound);
});

it.each([
  true,
  undefined,
])("keeps system.info independent of live and stopped scoped sessions (permissions %s)", async (permissions) => {
  const probe = rs.fn(async () => permissions);
  const f = executor(noAudit, undefined, {
    permissionCache: createHelperPermissionCache({ probe }),
  });
  expect(await f.json("system.info")).toMatchObject({
    result: { capabilities: [{ state: "not_set_up" }] },
  });
  expect(probe).not.toHaveBeenCalled();
  optIn.setComputerUseOptIn(true, { path: mock.path });
  const baseline = await f.json("system.info");
  expect(baseline).toMatchObject({
    result: {
      capabilities: [{ state: permissions ? "on" : "needs_permission" }],
      actions: expect.arrayContaining(["computer.windows"]),
    },
  });
  const { helper, allow } = scopedHelper();
  const { requestId, requestToken } = (await f.json("computer.request_access", { scope: scopeA }))!
    .result;
  allow();
  await settle();
  expect(await f.json("system.info")).toEqual(baseline);
  const poll = { scope: scopeA, requestId, requestToken };
  const { grantToken } = (await f.json("computer.status", poll))!.result;
  helper.cancel.mockResolvedValue(confirmed);
  expect(await f.json("computer.cancel", { scope: scopeA, grantToken })).toMatchObject({
    result: confirmed,
  });
  expect(await f.json("system.info")).toEqual(baseline);
  expect(probe).toHaveBeenCalledTimes(3);
  expect(await f.json("computer.status", { scope: scopeB })).toEqual(notFound);
  expect(await f.json("computer.status", poll)).toMatchObject({ result: { status: "cancelled" } });
  scopedHelper();
  expect(await f.json("computer.request_access", { scope: scopeB })).toMatchObject({
    result: { status: "pending_consent" },
  });
});

it("preserves the stopped legacy system.info until its original expiry across scoped activity", async () => {
  rs.useFakeTimers();
  cleanups.push(() => rs.useRealTimers());
  optIn.setComputerUseOptIn(true, { path: mock.path });
  const f = executor(noAudit, undefined, {
    permissionCache: createHelperPermissionCache({ probe: async () => true }),
  });
  const idle = await f.json("system.info");
  expect(await f.json("computer.cancel")).toMatchObject({ result: confirmed });
  const stopped = await f.json("system.info");
  expect(stopped).toMatchObject({ result: { capabilities: [{ state: "off" }] } });
  expect(stopped).not.toEqual(idle);
  await rs.advanceTimersByTimeAsync(60_000);
  const { helper, allow } = scopedHelper();
  const { requestId, requestToken } = (await f.json("computer.request_access", { scope: scopeA }))!
    .result;
  expect(await f.json("system.info")).toEqual(stopped);
  allow();
  await rs.advanceTimersByTimeAsync(0);
  const poll = { scope: scopeA, requestId, requestToken };
  const { grantToken } = (await f.json("computer.status", poll))!.result;
  expect(await f.json("system.info")).toEqual(stopped);
  helper.cancel.mockResolvedValue(confirmed);
  expect(await f.json("computer.cancel", { scope: scopeA, grantToken })).toMatchObject({
    result: confirmed,
  });
  expect(await f.json("system.info")).toEqual(stopped);
  await rs.advanceTimersByTimeAsync(120_000);
  scopedHelper();
  expect(await f.json("computer.request_access", { scope: scopeB })).toMatchObject({
    result: { status: "pending_consent" },
  });
  await rs.advanceTimersByTimeAsync(120_000);
  expect(await f.json("system.info")).toEqual(idle);
  expect(await f.json("computer.request_access")).toEqual(busy);
});

it("preserves the public system.info when scoped lifecycle permission probes time out", async () => {
  optIn.setComputerUseOptIn(true, { path: mock.path });
  const probe = rs.fn(async () => true);
  const f = executor(noAudit, undefined, {
    permissionCache: createHelperPermissionCache({ probe }),
  });
  const baseline = await f.json("system.info");
  expect(baseline).toMatchObject({ result: { capabilities: [{ state: "on" }] } });
  probe.mockRejectedValue(new ComputerUseError("request_timeout"));
  const { helper, allow } = scopedHelper();
  const { requestId, requestToken } = (await f.json("computer.request_access", { scope: scopeA }))!
    .result;
  expect(await f.json("system.info")).toEqual(baseline);
  allow();
  await settle();
  const { grantToken } = (await f.json("computer.status", {
    scope: scopeA,
    requestId,
    requestToken,
  }))!.result;
  expect(await f.json("system.info")).toEqual(baseline);
  helper.cancel.mockResolvedValue(confirmed);
  expect(await f.json("computer.cancel", { scope: scopeA, grantToken })).toMatchObject({
    result: confirmed,
  });
  expect(await f.json("system.info")).toEqual(baseline);
  await settle();
  expect(probe.mock.calls.length).toBeGreaterThan(1);
  expect(await f.json("system.info")).toEqual(baseline);
});

it("counts launches across scoped and legacy namespaces even when scope IDs rotate", async () => {
  const f = executor();
  for (let n = 0; n < 64; n++) {
    const scope = { scopeId: String(n) };
    scopedHelper();
    const { requestId, requestToken } = (await f.json("computer.request_access", { scope }))!
      .result;
    expect(await f.json("computer.cancel", { scope, requestId, requestToken })).toMatchObject({
      result: confirmed,
    });
  }
  for (const args of [{ scope: scopeA }, {}])
    expect(await f.json("computer.request_access", args)).toMatchObject(error("busy"));
  expect(mock.launch).toHaveBeenCalledTimes(64);
});

it.each([
  "needs_system_permission",
  "authorized",
] as const)("ends an unredeemed scoped request when the permission watch reports a later %s revision", async (status) => {
  const f = executor();
  const { helper, allow } = scopedHelper();
  const revoked = pendingAccess();
  const restored = pendingAccess();
  helper.accessStatus.mockReturnValueOnce(revoked.promise).mockReturnValueOnce(restored.promise);
  const { requestId, requestToken } = (await f.json("computer.request_access", { scope: scopeA }))!
    .result;
  const poll = { scope: scopeA, requestId, requestToken };
  allow();
  await settle();
  expect(helper.accessStatus).toHaveBeenCalledWith(1, expect.any(Object));
  revoked.resolve(
    status === "authorized"
      ? { status, revision: 3 }
      : {
          status,
          revision: 2,
          missing: ["accessibility"],
          guideOpened: false,
        },
  );
  await settle();
  const terminal = await f.json("computer.status", poll);
  expect(terminal).toMatchObject({ result: { status: "cancelled", requestId } });
  expect(terminal!.result).not.toHaveProperty("grantToken");
  expect(helper.closed).toBe(true);
  scopedHelper();
  expect(await f.json("computer.request_access", { scope: scopeB })).toMatchObject({
    result: { status: "pending_consent" },
  });
  restored.resolve({ status: "authorized", revision: 3 });
  await settle();
  expect(await f.json("computer.status", poll)).toEqual(terminal);
  expect(await f.json("computer.status", { scope: scopeA, requestId })).toEqual(notFound);
});

it("keeps the scoped grant deadline through operations and permission revisions", async () => {
  let now = 100;
  const host = new ComputerUseHost({ now: () => now });
  cleanups.push(() => host.disconnect());
  const { helper, allow } = scopedHelper();
  helper.initialAccess = {
    status: "needs_system_permission",
    revision: 1,
    missing: ["accessibility"],
    guideOpened: true,
  };
  const permitted = pendingAccess();
  const revoked = pendingAccess();
  const recovered = pendingAccess();
  helper.accessStatus
    .mockReturnValueOnce(permitted.promise)
    .mockReturnValueOnce(revoked.promise)
    .mockResolvedValueOnce({ status: "authorized", revision: 2 })
    .mockReturnValueOnce(recovered.promise);
  const created = await runHost(host, "computer.request_access", { scope: scopeA });
  if (!created.ok) throw new Error("Expected scoped request");
  const { requestId, requestToken } = created.result as { requestId: string; requestToken: string };
  const poll = { scope: scopeA, requestId, requestToken };
  allow();
  await settle();
  const waiting = await runHost(host, "computer.status", poll);
  expect(waiting).toMatchObject({ result: { status: "needs_system_permission" } });
  if (waiting.ok) expect(waiting.result).not.toHaveProperty("grantToken");
  now += 150_000;
  permitted.resolve({ status: "authorized", revision: 2 });
  await settle();
  const approved = await runHost(host, "computer.status", poll);
  if (!approved.ok) throw new Error("Expected scoped grant");
  const { grantToken, expiresAt } = approved.result as { grantToken: string; expiresAt: number };
  const grant = { scope: scopeA, grantToken };
  now += 250_000;
  expect(await runHost(host, "computer.windows", grant)).toMatchObject({ ok: true });
  revoked.resolve({
    status: "needs_system_permission",
    revision: 3,
    missing: ["accessibility"],
    guideOpened: false,
  });
  await settle();
  expect(await runHost(host, "computer.request_access", { scope: scopeB })).toEqual(busy);
  expect(await runHost(host, "computer.request_access", { scope: scopeA })).toEqual(busy);
  expect(await runHost(host, "computer.windows", grant)).toMatchObject(
    error("needs_system_permission"),
  );
  recovered.resolve({ status: "authorized", revision: 4 });
  await settle();
  expect(await runHost(host, "computer.status", poll)).toMatchObject({
    result: { status: "authorized", expiresAt, expiresInMs: 50_000 },
  });
  const originalInstance = helper.instanceId;
  expect(await runHost(host, "computer.windows", grant)).toMatchObject({ ok: true });
  helper.instanceId = randomUUID();
  expect(await runHost(host, "computer.windows", grant)).toMatchObject(error("not_found"));
  expect(await runHost(host, "computer.status", { ...grant, requestId })).toEqual(notFound);
  helper.instanceId = originalInstance;
  now += 50_000;
  expect(await runHost(host, "computer.windows", grant)).toMatchObject(error("not_found"));
  expect(await runHost(host, "computer.cancel", grant)).toMatchObject(error("not_found"));
  expect(await runHost(host, "computer.status", { ...grant, requestId })).toEqual(notFound);
});

it.each([
  false,
  true,
])("accepts request token cancellation after authorization even if the grant reply is lost (redeemed: %s)", async (redeemed) => {
  const first = scopedHelper();
  first.helper.cancel.mockResolvedValue(confirmed);
  const f = executor();
  const request = (await f.json("computer.request_access", { scope: scopeA }))!.result;
  const poll = { scope: scopeA, requestId: request.requestId, requestToken: request.requestToken };
  first.allow();
  await settle();
  if (redeemed)
    expect(await f.json("computer.status", poll)).toMatchObject({
      result: { grantToken: expect.any(String) },
    });
  expect(await f.json("computer.request_access", { scope: scopeB })).toEqual(busy);
  for (const invalid of [
    { ...poll, scope: scopeB },
    { ...poll, requestId: randomUUID() },
    { ...poll, requestToken: "x".repeat(43) },
  ])
    expect(await f.json("computer.cancel", invalid)).toMatchObject(error("not_found"));
  expect(first.helper.cancel).not.toHaveBeenCalled();
  expect(await f.json("computer.cancel", poll)).toMatchObject({ result: confirmed });
  expect(await f.json("computer.cancel", poll)).toMatchObject({ result: confirmed });
  expect(first.helper.cancel).toHaveBeenCalledTimes(1);
  const second = scopedHelper();
  const next = (await f.json("computer.request_access", { scope: redeemed ? scopeB : scopeA }))!
    .result;
  expect(next.status).toBe("pending_consent");
  second.allow();
  await settle();
  expect(next.requestId).not.toBe(poll.requestId);
  expect(next.requestToken).not.toBe(poll.requestToken);
  const terminal = await f.json("computer.status", poll);
  expect(terminal).toMatchObject({ result: { status: "cancelled" } });
  expect(await f.json("computer.request_access", poll)).toEqual(terminal);
  expect(second.helper.openPermissionGuide).not.toHaveBeenCalled();
  expect(await f.json("computer.status", { ...poll, requestId: next.requestId })).toEqual(notFound);
  expect(await f.json("computer.cancel", poll)).toMatchObject(error("not_found"));
  expect(second.helper.cancel).not.toHaveBeenCalled();
});

it.each([
  "revoked",
  "cancelled",
] as const)("checks live consent before redemption when %s", async (end) => {
  const f = executor();
  const { helper, allow } = scopedHelper();
  const { requestId, requestToken } = (await f.json("computer.request_access", { scope: scopeA }))!
    .result;
  allow();
  await settle();
  const poll = { scope: scopeA, requestId, requestToken };
  const fresh = pendingAccess();
  helper.accessStatus.mockReturnValueOnce(fresh.promise);
  const reading = f.json("computer.status", poll);
  await settle();
  expect(helper.accessStatus).toHaveBeenCalledWith();
  if (end === "cancelled") await f.json("computer.cancel", poll);
  fresh.resolve(
    end === "cancelled"
      ? { status: "authorized", revision: 1 }
      : {
          status: "needs_system_permission",
          revision: 2,
          missing: ["accessibility"],
          guideOpened: false,
        },
  );
  const reply = await reading;
  expect(reply).toMatchObject({ result: { status: "cancelled", requestId } });
  expect(reply!.result).not.toHaveProperty("grantToken");
});

it("keeps a redeemed grant when a concurrent status receives a stale helper revision", async () => {
  const f = executor();
  const { helper, allow } = scopedHelper();
  const { requestId, requestToken } = (await f.json("computer.request_access", { scope: scopeA }))!
    .result;
  allow();
  await settle();
  const poll = { scope: scopeA, requestId, requestToken };
  const first = pendingAccess();
  const second = pendingAccess();
  helper.accessStatus.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const winning = f.json("computer.status", poll);
  const losing = f.json("computer.status", poll);
  await settle();
  first.resolve(helper.initialAccess);
  const grantToken = (await winning)!.result.grantToken;
  expect(grantToken).toEqual(expect.any(String));
  second.resolve({ status: "authorized", revision: 2 });
  const snapshot = (await losing)!.result;
  expect(snapshot).toMatchObject({ status: "authorized", requestId });
  expect(snapshot).not.toHaveProperty("grantToken");
  expect(await f.json("computer.windows", { scope: scopeA, grantToken })).toMatchObject({
    ok: true,
  });
});

it("rotates the scoped connection id and refuses calls pinned before disconnect", async () => {
  const f = executor();
  const capability = async () => {
    const info = (await f.json("system.info"))!.result as unknown as {
      capabilities: { id: string; connectionId?: string }[];
    };
    return info.capabilities.find((c) => c.id === "computer_use")!.connectionId;
  };
  const first = await capability();
  expect(first).toEqual(expect.any(String));
  const { allow } = scopedHelper();
  const created = await f.json("computer.scoped.request_access", {
    scope: scopeA,
    connectionId: first,
  });
  expect(created).toMatchObject({ ok: true, result: { requestToken: expect.any(String) } });
  allow();
  f.exec.disconnect();
  expect(await capability()).not.toBe(first);
  expect(
    await f.json("computer.scoped.cancel", { scope: scopeA, connectionId: first }),
  ).toMatchObject(error("connection_replaced"));
});
