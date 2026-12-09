import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import * as childProcess from "node:child_process" with { rstest: "importActual" };
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { createExecutor, type HostAudit } from "../executor.js";
import { decodeMeta, encodeMeta, FRAME_TYPE, type Frame } from "../frame.js";
import type { OutboundEnvelope } from "../protocol.js";
import type { ComputerUseBridge } from "./bridge.js";
import { discoverHelper } from "./discovery.js";
import * as discovery from "./discovery.js" with { rstest: "importActual" };
import { ComputerUseHost } from "./host.js";
import { createHelperPermissionCache } from "./launch.js";
import { ComputerUseError, PNG_LIMIT, type Results } from "./protocol.js";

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

function fakeHelper() {
  type Disconnect = Parameters<ComputerUseBridge["onDisconnect"]>[0];
  type Notice = Parameters<ComputerUseBridge["onNotice"]>[0];
  let disconnect: Disconnect | undefined;
  let notice: Notice | undefined;
  const helper = {
    instanceId: randomUUID(),
    helperPid: process.pid,
    closed: false,
    onNotice: (listener: Notice) => {
      notice = listener;
    },
    /** The person presses Stop, or Resume on a paused helper. */
    notify: (value: "stopped" | "resumed") => notice?.(value),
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
          result: { binding: string; [field: string]: unknown };
          error?: { code: string; message: string; details?: unknown };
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
  /** The first window call starts the helper. */
  const start = async (from = peer) => {
    expect(await json("computer.windows", {}, from)).toMatchObject({ ok: true });
  };
  const bind = async (from = peer, windowId = 1) =>
    (await json("computer.bind", { window: windowId }, from))!.result.binding;
  return { exec, json, binary, bind, start };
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

function input(binding: string) {
  return { binding, actionId, action: "type_text", text };
}

it("starts the helper on the first window call with no approval and records the opt-in", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  expect(await f.json("computer.windows")).toMatchObject({
    ok: true,
    result: { windows: [{ window: 1 }] },
  });
  expect(mock.launch).toHaveBeenCalledTimes(1);
  const [options] = mock.launch.mock.calls[0];
  expect(options).toMatchObject({ appPath: "/fake/Rome Computer Use.app", includeAccess: true });
  expect(Object.keys(options).sort()).toEqual(
    ["appPath", "includeAccess", "locale", "startupTimeoutMs"].sort(),
  );
  expect(optIn.readComputerUseOptIn({ path: mock.path })).toMatchObject({
    optedIn: true,
    source: "request_access",
  });
  const binding = await f.bind();
  expect(await f.json("computer.observe", { binding })).toMatchObject({
    ok: true,
    result: { binding, tree: { title: "private-ax-text" } },
  });
  expect(await f.json("computer.act", input(binding))).toMatchObject({
    result: { binding, actionId, dispatched: true },
  });
  expect(await f.json("computer.unbind", { binding })).toMatchObject({
    result: { binding, released: true },
  });
  expect(await f.json("computer.observe", { binding })).toMatchObject(error("binding_not_found"));
  expect(mock.launch).toHaveBeenCalledTimes(1);
});

it("advertises only the window operations", async () => {
  expect((await new ComputerUseHost().info(peer)).actions.sort()).toEqual(
    [
      "computer.act",
      "computer.bind",
      "computer.observe",
      "computer.unbind",
      "computer.windows",
    ].sort(),
  );
});

it("answers another Rome with busy while a session runs, and serves it once that ends", async () => {
  const first = fakeHelper();
  mock.launch.mockResolvedValueOnce(first).mockResolvedValueOnce(fakeHelper());
  const f = executor();
  await f.start();
  expect(await f.json("computer.windows", {}, other)).toMatchObject(error("busy"));
  first.close();
  await f.start(other);
  expect(await f.json("computer.windows")).toMatchObject(error("busy"));
});

function holdLaunch() {
  let finish!: (helper: ReturnType<typeof fakeHelper>) => void;
  mock.launch.mockReturnValueOnce(
    new Promise<ReturnType<typeof fakeHelper>>((resolve) => {
      finish = resolve;
    }),
  );
  return finish;
}

it("closes a helper launched after disconnect and refuses every call waiting for it", async () => {
  const finish = holdLaunch();
  const stale = fakeHelper();
  const host = new ComputerUseHost();
  cleanups.push(() => host.disconnect());
  const windows = runHost(host, "computer.windows");
  const bind = runHost(host, "computer.bind", { window: 1 });
  await expect.poll(() => mock.launch.mock.calls.length).toBe(1);
  host.disconnect();
  finish(stale);

  for (const result of await Promise.all([windows, bind]))
    expect(result).toMatchObject(error("connection_closed"));
  expect(stale.close).toHaveBeenCalledTimes(1);
  expect(stale.windows).not.toHaveBeenCalled();
  expect(stale.bind).not.toHaveBeenCalled();
  expect(stale.accessStatus).not.toHaveBeenCalled();
  expect(await runHost(host, "computer.observe", { binding: nativeId }, other)).toMatchObject(
    error("binding_not_found"),
  );
});

it("keeps the reconnected session when the previous connection's launch finishes", async () => {
  const finish = holdLaunch();
  const stale = fakeHelper();
  const fresh = fakeHelper();
  mock.launch.mockResolvedValueOnce(fresh);
  const host = new ComputerUseHost();
  cleanups.push(() => host.disconnect());
  const windows = runHost(host, "computer.windows");
  await expect.poll(() => mock.launch.mock.calls.length).toBe(1);
  host.disconnect();
  const bound = await runHost(host, "computer.bind", { window: 1 }, other);
  if (!bound.ok) throw new Error(bound.error.code);
  const { binding } = bound.result as { binding: string };
  finish(stale);

  expect(await windows).toMatchObject(error("connection_closed"));
  expect(stale.close).toHaveBeenCalledTimes(1);
  expect(stale.windows).not.toHaveBeenCalled();
  expect(await runHost(host, "computer.observe", { binding }, other)).toMatchObject({ ok: true });
  expect(fresh.observe).toHaveBeenCalledTimes(1);
  expect(fresh.closed).toBe(false);
  expect(mock.launch).toHaveBeenCalledTimes(2);
});

it("stops before launch when the connection ends during helper discovery", async () => {
  let finish!: (path: string) => void;
  mock.discover.mockReturnValueOnce(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  const host = new ComputerUseHost();
  cleanups.push(() => host.disconnect());
  const windows = runHost(host, "computer.windows");
  await expect.poll(() => mock.discover.mock.calls.length).toBe(1);
  host.disconnect();
  finish("/fake/Rome Computer Use.app");

  expect(await windows).toMatchObject(error("connection_closed"));
  expect(mock.launch).not.toHaveBeenCalled();
});

it("refuses a window call before the helper started with binding_not_found", async () => {
  const f = executor();
  expect(await f.json("computer.observe", { binding: nativeId })).toMatchObject(
    error("binding_not_found"),
  );
  expect(mock.launch).not.toHaveBeenCalled();
});

it("names missing permissions and brings the guide back for a call that starts work", async () => {
  const helper = fakeHelper();
  const missing: Results["access_status"] = {
    status: "needs_system_permission",
    revision: 1,
    missing: ["screen_recording"],
    guideOpened: true,
  };
  helper.initialAccess = missing;
  helper.openPermissionGuide.mockResolvedValue(missing);
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  expect(await f.json("computer.windows")).toMatchObject({
    ok: false,
    error: {
      code: "needs_system_permission",
      message: expect.stringContaining("Screen Recording"),
      details: { missing: ["screen_recording"], guideOpened: true },
    },
  });
  expect(helper.openPermissionGuide).toHaveBeenCalledTimes(1);
  helper.openPermissionGuide.mockResolvedValueOnce({ status: "authorized", revision: 2 });
  expect(await f.json("computer.windows")).toMatchObject({ ok: true });
  expect(helper.windows).toHaveBeenCalledTimes(1);
});

it("pauses on Stop until the person presses Resume, across reconnections", async () => {
  const session = fakeHelper();
  const paused = fakeHelper();
  const next = fakeHelper();
  mock.launch
    .mockResolvedValueOnce(session)
    .mockResolvedValueOnce(paused)
    .mockResolvedValueOnce(next);
  const f = executor();
  const binding = await f.bind();
  session.notify("stopped");
  expect(session.closed).toBe(true);
  await settle();
  expect(mock.launch).toHaveBeenNthCalledWith(2, expect.objectContaining({ paused: true }));
  expect(mock.launch.mock.calls[1][0]).not.toHaveProperty("includeAccess");
  for (const [action, args] of [
    ["computer.windows", {}],
    ["computer.act", input(binding)],
  ] as const)
    expect(await f.json(action, args)).toMatchObject({
      ok: false,
      error: { code: "stopped", message: expect.stringContaining("Resume") },
    });
  f.exec.disconnect();
  expect(await f.json("computer.windows")).toMatchObject(error("stopped"));
  expect(mock.launch).toHaveBeenCalledTimes(2);
  paused.notify("resumed");
  expect(paused.closed).toBe(true);
  expect(await f.json("computer.windows")).toMatchObject({ ok: true });
  expect(mock.launch).toHaveBeenCalledTimes(3);
  expect(mock.launch.mock.calls[2][0]).not.toHaveProperty("paused");
});

it("reports stopped in system.info and shows Resume again when its helper went away", async () => {
  const session = fakeHelper();
  const paused = fakeHelper();
  mock.launch.mockResolvedValueOnce(session).mockResolvedValueOnce(paused);
  const host = new ComputerUseHost({ discover: discoverHelper });
  cleanups.push(() => host.disconnect());
  await runHost(host, "computer.windows");
  session.notify("stopped");
  await settle();
  expect((await host.info(peer)).capability.state).toBe("stopped");
  paused.close();
  mock.launch.mockResolvedValueOnce(fakeHelper());
  expect(await runHost(host, "computer.windows")).toMatchObject(error("stopped"));
  await settle();
  expect(mock.launch).toHaveBeenCalledTimes(3);
  expect(mock.launch.mock.calls[2][0]).toMatchObject({ paused: true });
});

it("refuses every call while the person turned Computer Use off on this Mac", async () => {
  optIn.setComputerUseOptIn(false, { path: mock.path, source: "manual" });
  const f = executor();
  expect(await f.json("computer.windows")).toMatchObject(error("computer_use_off"));
  expect(mock.launch).not.toHaveBeenCalled();
});

it("sends a screenshot only as a binary frame and audits only metadata", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const calls: unknown[] = [];
  const audit: HostAudit = {
    ...noAudit,
    start: async (...args) => {
      calls.push(args);
      return 1;
    },
    end: (...args) => {
      calls.push(args);
    },
  };
  const f = executor(audit);
  const binding = await f.bind();
  expect(await f.json("computer.observe", { binding, screenshot: true })).toMatchObject(
    error("screenshot_requires_binary"),
  );
  const observed = await f.binary("computer.observe", { binding, screenshot: true });
  expect(observed.response).toMatchObject({
    ok: true,
    result: { binding, screenshot: { mimeType: "image/png", bytes: png.length } },
  });
  expect(observed.body).toEqual(png);
  expect(await f.json("computer.act", input(binding))).toMatchObject({ ok: true });
  const log = JSON.stringify(calls, (_key, value) =>
    value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value,
  );
  expect(log).toContain(actionId.toLowerCase());
  for (const secret of [text, title, "private-ax-text", png.toString("base64")])
    expect(log).not.toContain(secret);
});

it("passes the current locale to each new helper session", async () => {
  const first = fakeHelper();
  mock.launch.mockResolvedValueOnce(first).mockResolvedValueOnce(fakeHelper());
  let locale = "en";
  const computerUseLocale = rs.fn(() => locale);
  const f = executor(noAudit, undefined, { computerUseLocale });
  expect(computerUseLocale).not.toHaveBeenCalled();
  locale = "ja";
  await f.start();
  expect(mock.launch).toHaveBeenNthCalledWith(1, expect.objectContaining({ locale: "ja" }));
  first.close();
  locale = "zh-Hant";
  await f.start(other);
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
  await executor(noAudit, bundledAppPath).json("computer.windows");
  expect(mock.discover).toHaveBeenCalledWith({ bundledAppPath });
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

it("ends an idle session and closes its helper", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const host = new ComputerUseHost({ discover: discoverHelper, idleMs: 20 });
  cleanups.push(() => host.disconnect());
  await runHost(host, "computer.windows");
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

it("reports an unstaged bundled helper before opt-in without discovering or probing it", async () => {
  const ensureHelper = rs.fn(async () => true);
  const probePermissions = rs.fn(async () => true);
  mock.installed.mockReturnValue(undefined);
  const host = new ComputerUseHost({ ensureHelper, helperAvailable: () => true, probePermissions });
  expect(await host.info(peer)).toMatchObject({
    capability: { state: "not_set_up", optedIn: false },
    actions: expect.arrayContaining(["computer.windows", "computer.act"]),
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
  await runHost(host, "computer.windows");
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
