import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import * as childProcess from "node:child_process" with { rstest: "importActual" };
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { DeviceConnector } from "../connector.js";
import { createExecutor, type HostAudit } from "../executor.js";
import { decodeMeta, encodeMeta, FRAME_TYPE, type Frame } from "../frame.js";
import type { OutboundEnvelope } from "../protocol.js";
import type { ComputerUseBridge, RequestOptions } from "./bridge.js";
import { discoverHelper } from "./discovery.js";
import * as discovery from "./discovery.js" with { rstest: "importActual" };
import { COMPUTER_USE_GUIDE } from "./guide.js";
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
const nativeId = randomUUID();
const png = Buffer.from("private-screenshot-bytes");
const shellToken = `romedev_${"t".repeat(43)}`;
const text = "private-input-text";
const title = "private-window-title";
const tree = '1 AXWindow {"title":"private-ax-text","actions":[]}';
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fakeHelper() {
  type Disconnect = Parameters<ComputerUseBridge["onDisconnect"]>[0];
  let disconnect: Disconnect | undefined;
  const helper = {
    closed: false,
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
    act: rs.fn(
      async (): Promise<Results["act"]> => ({
        binding: nativeId,
        dispatched: true,
        completedSteps: 1,
      }),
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
          result: { session: string; [field: string]: unknown };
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
    (await json("computer.bind", { window: windowId }, from))!.result.session;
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

function input(session: string) {
  return { session, steps: [{ type: "type_text", text }] };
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
  const session = await f.bind();
  expect(await f.json("computer.observe", { session })).toMatchObject({
    ok: true,
    result: { session, tree },
  });
  expect(await f.json("computer.act", input(session))).toMatchObject({
    result: { session, dispatched: true },
  });
  expect(await f.json("computer.unbind", { session })).toMatchObject({
    result: { session, released: true },
  });
  for (const [action, args] of [
    ["computer.observe", { session }],
    ["computer.act", input(session)],
    ["computer.unbind", { session }],
  ] as const)
    expect(await f.json(action, args)).toMatchObject({
      ok: false,
      error: { code: "session_expired", message: expect.stringContaining("computer.bind") },
    });
  expect(mock.launch).toHaveBeenCalledTimes(1);
});

it("closes the helper as soon as the last session is unbound", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const first = await f.bind(peer, 1);
  const second = await f.bind(peer, 2);
  expect(first).not.toBe(second);
  expect(await f.json("computer.unbind", { session: first })).toMatchObject({ ok: true });
  expect(helper.closed).toBe(false);
  expect(await f.json("computer.unbind", { session: second })).toMatchObject({ ok: true });
  expect(helper.unbind).toHaveBeenCalledTimes(2);
  expect(helper.closed).toBe(true);
});

it("returns the open session when a bound window is bound again", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  expect(await f.json("computer.bind", { window: 1 }, peer)).toMatchObject({
    ok: true,
    result: { session, window: { window: 1 } },
  });
  expect(helper.bind).toHaveBeenCalledTimes(2);
});

it("limits the host to eight sessions and rebinds an open window at the limit", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const bind = (window: number, from = peer) => f.json("computer.bind", { window }, from);
  const first = await bind(1);
  expect(first).toMatchObject({ ok: true });
  for (let window = 2; window <= 8; window++)
    expect(await bind(window)).toMatchObject({ ok: true });
  expect(await bind(9)).toMatchObject(error("too_many_sessions"));
  expect(await bind(1, other)).toMatchObject({ result: { session: first!.result.session } });
  expect(await bind(9, other)).toMatchObject(error("too_many_sessions"));
});

it("gives a host with no sessions the shared helper's device-full refusal", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  helper.bind.mockRejectedValueOnce(new ComputerUseError("busy"));
  const refused = await f.json("computer.bind", { window: 1 });
  expect(refused).toMatchObject({
    ok: false,
    error: {
      kind: "unavailable",
      code: "device_sessions_full",
      details: { code: "device_sessions_full" },
      message: expect.stringMatching(/32 session slots.*continue in chat.*try again/i),
    },
  });
  expect(refused!.error!.message).not.toMatch(/unbind/i);
});

it("suggests unbinding an open window when the shared helper is full", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  await f.bind();
  helper.bind.mockRejectedValueOnce(new ComputerUseError("busy"));
  expect(await f.json("computer.bind", { window: 2 }, other)).toMatchObject({
    ok: false,
    error: {
      kind: "unavailable",
      code: "device_sessions_full",
      details: { code: "device_sessions_full" },
      message: expect.stringMatching(/unbind.*window.*no longer need.*try again/i),
    },
  });
});

it("counts an expired session against the host limit until the helper releases it", async () => {
  rs.useFakeTimers();
  const host = new ComputerUseHost({ idleMs: 1000 });
  const bind = (window: number) => runHost(host, "computer.bind", { window });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    expect(await bind(1)).toMatchObject({ ok: true });
    await rs.advanceTimersByTimeAsync(500);
    for (let window = 2; window <= 8; window++)
      expect(await bind(window)).toMatchObject({ ok: true });
    const releaseFailure = new ComputerUseError("internal_error");
    helper.unbind.mockRejectedValueOnce(releaseFailure).mockRejectedValueOnce(releaseFailure);
    await rs.advanceTimersByTimeAsync(500);
    expect(helper.unbind).toHaveBeenCalledTimes(2);
    expect(await bind(9)).toMatchObject(error("too_many_sessions"));
    await rs.advanceTimersByTimeAsync(250);
    for (let window = 2; window <= 8; window++)
      expect(await bind(window)).toMatchObject({ ok: true });
    await rs.advanceTimersByTimeAsync(750);
    expect(helper.unbind).toHaveBeenCalledTimes(3);
    expect(await bind(10)).toMatchObject({ ok: true });
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("lets any caller with a session ID use it and lists windows without ownership", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const bind = async (window: number, from = peer) =>
    (await f.json("computer.bind", { window }, from))!;
  const a = (await bind(1)).result.session;
  const b = (await bind(2)).result.session;
  expect(b).not.toBe(a);
  expect((await bind(1, other)).result.session).toBe(a);
  helper.windows.mockImplementation(async () => ({
    windows: [
      { ...window, bounds: [...window.bounds], ownership: "mine" as const, binding: nativeId },
    ],
  }));
  const listed = (await f.json("computer.windows", {}, other))!;
  expect(listed).toMatchObject({ ok: true, result: { windows: [{ window: window.window }] } });
  const [listedWindow] = listed.result.windows as Record<string, unknown>[];
  for (const field of ["ownership", "binding", "session"])
    expect(listedWindow).not.toHaveProperty(field);
  expect(await f.json("computer.observe", { session: a }, other)).toMatchObject({ ok: true });
  expect(await f.json("computer.act", input(a), other)).toMatchObject({ ok: true });
  expect(await f.json("computer.unbind", { session: a }, other)).toMatchObject({ ok: true });
  expect(await f.json("computer.observe", { session: a })).toMatchObject(error("session_expired"));
  expect(await f.json("computer.observe", { session: b })).toMatchObject({ ok: true });
});

it("answers status without starting the shared helper", async () => {
  const probePermissions = rs.fn(async () => true);
  const host = new ComputerUseHost({
    isOptedIn: () => true,
    setOptedIn: () => {},
    probePermissions,
    coldProbeWaitMs: 1_000,
  });
  cleanups.push(() => host.disconnect());
  expect((await host.info()).capability.state).toBe("on");
  expect(probePermissions).toHaveBeenCalledTimes(1);
  expect(mock.launch).not.toHaveBeenCalled();
});

it("ends a session whose window the helper no longer holds", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  helper.observe.mockRejectedValueOnce(new ComputerUseError("binding_unavailable"));
  expect(await f.json("computer.observe", { session })).toMatchObject(error("session_expired"));
  expect(helper.closed).toBe(true);
  expect(await f.json("computer.observe", { session })).toMatchObject(error("session_expired"));
});

it.each([
  {
    steps: [{ type: "perform", element: 17, action: "AXPress" }],
    progress: { failedPhase: "observe" },
  },
  {
    steps: [
      { type: "key_press", key: "cmd+a" },
      { type: "type_text", text: "Verified Alpha." },
    ],
    progress: { failedStep: 1 },
  },
])("keeps the same binding after a transient window check at $progress", async ({
  steps,
  progress,
}) => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  helper.act.mockRejectedValueOnce(
    new ComputerUseError("window_unavailable", { completedSteps: 1 }),
  );
  expect(await f.json("computer.act", { session, steps, observe: true })).toMatchObject({
    error: {
      code: "window_unavailable",
      kind: "stale",
      details: { completedSteps: 1, ...progress },
    },
  });
  expect(await f.json("computer.observe", { session })).toMatchObject({
    result: { session, tree },
  });
  expect(helper.observe.mock.calls[0][0]).toBe(nativeId);
  expect(helper.act).toHaveBeenCalledTimes(1);
  expect(helper.bind).toHaveBeenCalledTimes(1);
  expect(helper.unbind).not.toHaveBeenCalled();
});

it("advertises only the window operations, with their usage and the guide", async () => {
  const info = await new ComputerUseHost().info();
  expect(info.actions.sort()).toEqual(
    [
      "computer.act",
      "computer.bind",
      "computer.observe",
      "computer.unbind",
      "computer.windows",
    ].sort(),
  );
  expect(Object.keys(info.usage).sort()).toEqual(info.actions);
  expect(info.capability.guide).toBe(COMPUTER_USE_GUIDE);
});

it("publishes no usage or guide while the helper is missing", async () => {
  mock.installed.mockReturnValue(undefined);
  const info = await new ComputerUseHost().info();
  expect(info).toMatchObject({ actions: [], usage: {}, capability: { state: "off" } });
  expect(info.capability).not.toHaveProperty("guide");
});

it("runs calls from two Rome instances one after the other, with no busy", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const order: string[] = [];
  helper.windows.mockImplementation(async () => {
    order.push("windows:start");
    await delay(5);
    order.push("windows:end");
    return { windows: [{ ...window, bounds: [...window.bounds] }] };
  });
  helper.bind.mockImplementation(async (id: number) => {
    order.push("bind:start");
    await delay(5);
    order.push("bind:end");
    return { binding: nativeId, window: { ...window, window: id, bounds: [...window.bounds] } };
  });
  const f = executor();
  const [listed, bound] = await Promise.all([
    f.json("computer.windows", {}, peer),
    f.json("computer.bind", { window: 1 }, other),
  ]);
  expect(listed).toMatchObject({ ok: true });
  expect(bound).toMatchObject({ ok: true, result: { session: expect.any(String) } });
  expect(order).toEqual(["windows:start", "windows:end", "bind:start", "bind:end"]);
  expect(mock.launch).toHaveBeenCalledTimes(1);
  const session = bound!.result.session;
  expect(await f.json("computer.act", input(session), other)).toMatchObject({ ok: true });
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

it("refuses window calls when the device switch turns off while waiting for the helper", async () => {
  let enabled = true;
  const finish = holdLaunch();
  const helper = fakeHelper();
  const f = executor(noAudit, undefined, { executionEnabled: () => enabled });
  const windows = f.json("computer.windows");
  const bind = f.json("computer.bind", { window: 1 });
  await expect.poll(() => mock.launch.mock.calls.length).toBe(1);
  enabled = false;
  finish(helper);
  for (const response of await Promise.all([windows, bind]))
    expect(response).toMatchObject({
      ok: false,
      error: { code: "computer_use_off", kind: "unavailable" },
    });
  expect(helper.windows).not.toHaveBeenCalled();
  expect(helper.bind).not.toHaveBeenCalled();
});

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
  expect(await runHost(host, "computer.observe", { session: nativeId }, other)).toMatchObject(
    error("session_expired"),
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
  const { session } = bound.result as { session: string };
  finish(stale);

  expect(await windows).toMatchObject(error("connection_closed"));
  expect(stale.close).toHaveBeenCalledTimes(1);
  expect(stale.windows).not.toHaveBeenCalled();
  expect(await runHost(host, "computer.observe", { session }, other)).toMatchObject({ ok: true });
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

it("refuses a session call before the helper started with session_expired", async () => {
  const f = executor();
  expect(await f.json("computer.observe", { session: nativeId })).toMatchObject(
    error("session_expired"),
  );
  expect(mock.launch).not.toHaveBeenCalled();
});

it("closes a helper whose launch ends after the connection did, and runs nothing", async () => {
  const stale = fakeHelper();
  const fresh = fakeHelper();
  let finish!: (helper: ReturnType<typeof fakeHelper>) => void;
  mock.launch
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce(fresh);
  const host = new ComputerUseHost({ discover: discoverHelper });
  cleanups.push(() => host.disconnect());
  const pending = runHost(host, "computer.windows");
  await expect.poll(() => mock.launch.mock.calls.length).toBe(1);
  host.disconnect();
  const next = runHost(host, "computer.bind", { window: 1 });
  expect(await next).toMatchObject({ ok: true });
  finish(stale);
  expect(await pending).toMatchObject(error("connection_closed"));
  expect(stale.close).toHaveBeenCalled();
  expect(stale.windows).not.toHaveBeenCalled();
  expect(fresh.bind).toHaveBeenCalledTimes(1);
  expect(fresh.closed).toBe(false);
});

it("discards calls prepared before disconnect even when their audit starts late", async () => {
  let release!: (seq: number) => void;
  const stale = new Promise<number>((resolve) => {
    release = resolve;
  });
  const audit = { ...noAudit, start: rs.fn(noAudit.start).mockReturnValueOnce(stale) };
  const f = executor(audit);
  const pending = f.json("computer.windows");
  f.exec.disconnect();
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  await f.bind();
  release(1);
  expect(await pending).toBeUndefined();
  expect(helper.windows).not.toHaveBeenCalled();
  expect(helper.closed).toBe(false);
});

it.each([
  "json",
  "binary",
])("answers DeviceConnector when a %s request's audit stalls", async (transport) => {
  let finish!: (seq: number) => void;
  const audit = {
    ...noAudit,
    start: rs.fn(
      () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    ),
    end: rs.fn(),
  };
  const fetch = rs
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(Response.json({ gatewayUrl: "wss://gateway.example" }));
  const sent = rs.fn();
  let exec!: ReturnType<typeof createExecutor>;
  const connector = new DeviceConnector({
    credential: { cloudUrl: "https://cloud.example", token: "test" },
    connect: (gateway) => {
      exec = createExecutor(
        "Mac",
        audit,
        ({ id, payload }) => {
          sent();
          gateway.onMessage({ id, from: other, payload });
          return true;
        },
        [],
        (frame) => {
          sent();
          gateway.onFrame!({ ...frame, peer: other });
          return true;
        },
      );
      queueMicrotask(() => gateway.onStatus?.("online"));
      return {
        send: ({ id, payload }) => {
          void exec.receive({ id, from: peer, payload });
          return true;
        },
        sendFrame: (frame) => {
          void exec.receiveFrame({ ...frame, peer });
          return true;
        },
        stop: () => {},
      };
    },
  });
  rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
  try {
    const call =
      transport === "json"
        ? connector.run(other, "computer.bind", { window: 1 })
        : connector
            .runBinary(other, "computer.bind", { window: 1 }, new Uint8Array())
            .then((r) => r.response);
    const reply = rs.fn();
    void call.then(reply);
    await rs.advanceTimersByTimeAsync(0);
    expect(audit.start).toHaveBeenCalledTimes(1);
    await rs.advanceTimersByTimeAsync(44_999);
    expect(reply).not.toHaveBeenCalled();
    await rs.advanceTimersByTimeAsync(1);
    expect(reply.mock.calls).toMatchObject([
      [{ error: { code: "request_timeout", kind: "unavailable" } }],
    ]);
    expect(audit.end).not.toHaveBeenCalled();
    await rs.advanceTimersByTimeAsync(15_001);
    finish(7);
    await exec.idle();
    expect(sent).toHaveBeenCalledTimes(1);
    expect(audit.end.mock.calls).toMatchObject([
      [
        7,
        "computer.bind",
        "error",
        {
          errorCode: "request_timeout",
          durationMs: 45_000,
          replyBytes: expect.any(Number),
        },
        {},
        [],
      ],
    ]);
    expect(audit.end.mock.calls[0]![3].replyBytes).toBeGreaterThan(0);
    expect(mock.launch).not.toHaveBeenCalled();
  } finally {
    finish?.(7);
    exec?.disconnect();
    connector.stop();
    fetch.mockRestore();
    rs.useRealTimers();
  }
});

it("opens the setup guide when a grant disappears during an action and preserves its progress", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  helper.act.mockRejectedValueOnce(
    new ComputerUseError("screen_recording_permission_required", { completedSteps: 0 }),
  );
  helper.openPermissionGuide.mockResolvedValueOnce({
    status: "needs_system_permission",
    revision: 2,
    missing: ["screen_recording"],
    guideOpened: true,
  });
  const reply = await f.json("computer.act", input(session));
  expect(reply?.error).toMatchObject({
    code: "screen_recording_permission_required",
    kind: "unavailable",
    message: expect.stringMatching(/Screen Recording.*continue in chat/),
    details: {
      code: "screen_recording_permission_required",
      completedSteps: 0,
      failedStep: 0,
      missing: ["screen_recording"],
      guideOpened: true,
    },
  });
  expect(helper.openPermissionGuide).toHaveBeenCalledTimes(1);
});

it("returns stale for revoked sessions without reopening the permission guide", async () => {
  const helper = fakeHelper();
  let revoke!: (access: Results["access_status"]) => void;
  helper.accessStatus.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        revoke = resolve;
      }),
  );
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  revoke({
    status: "needs_system_permission",
    revision: 2,
    missing: ["accessibility"],
    guideOpened: false,
  });
  await settle();
  for (const [operation, args] of [
    ["computer.observe", { session }],
    ["computer.act", input(session)],
    ["computer.unbind", { session }],
  ] as const)
    expect(await f.json(operation, args)).toMatchObject({
      error: { kind: "stale", code: "session_expired" },
    });
  expect(helper.openPermissionGuide).not.toHaveBeenCalled();
});

it.each([
  "missing",
  "restored",
  "already restored at next watch",
])("rejects a bind reply from before revocation (grant %s)", async (grant) => {
  const helper = fakeHelper();
  let notify!: (access: Results["access_status"]) => void;
  helper.accessStatus.mockImplementation(
    () =>
      new Promise((resolve) => {
        notify = resolve;
      }),
  );
  const bind = helper.bind.getMockImplementation()!;
  let finish!: () => void;
  helper.bind.mockImplementationOnce(async (window) => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return bind(window);
  });
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const binding = f.json("computer.bind", { window: 1 });
  await settle();
  if (grant !== "already restored at next watch") {
    notify({
      status: "needs_system_permission",
      revision: 2,
      missing: ["accessibility"],
      guideOpened: false,
    });
    await settle();
  }
  if (grant !== "missing") {
    notify({ status: "authorized", revision: 3 });
    await settle();
  }
  finish();
  expect(await binding).toMatchObject(
    grant !== "missing"
      ? {
          error: { code: "session_expired", kind: "stale" },
        }
      : {
          error: {
            code: "needs_system_permission",
            kind: "unavailable",
            details: { missing: ["accessibility"], guideOpened: false },
          },
        },
  );
  expect(helper.closed).toBe(true);
  expect(helper.openPermissionGuide).not.toHaveBeenCalled();
});

it("clears dead sessions when permissions revoke and recover between watches", async () => {
  const helper = fakeHelper();
  let nextBinding = 0;
  helper.bind.mockImplementation(async (id: number) => ({
    binding: `00000000-0000-4000-8000-${String(++nextBinding).padStart(12, "0")}`,
    window: { ...window, window: id, bounds: [...window.bounds] },
  }));
  let notify!: (access: Results["access_status"]) => void;
  helper.accessStatus.mockImplementation(
    () =>
      new Promise((resolve) => {
        notify = resolve;
      }),
  );
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const sessions: string[] = [];
  for (let w = 1; w <= 8; w += 1) {
    const bound = await f.json("computer.bind", { window: w });
    sessions.push((bound as { result: { session: string } }).result.session);
  }
  expect(await f.json("computer.bind", { window: 9 })).toMatchObject({
    error: { code: "too_many_sessions", kind: "unavailable" },
  });
  notify({ status: "authorized", revision: 3 });
  await settle();
  expect(await f.json("computer.observe", { session: sessions[0] })).toMatchObject({
    error: { code: "session_expired", kind: "stale" },
  });
  expect(helper.observe).not.toHaveBeenCalled();
  expect(await f.json("computer.bind", { window: 9 })).toMatchObject({
    ok: true,
    result: { window: { window: 9 } },
  });
});

it("reports interrupted when the helper exits while opening the permission guide", async () => {
  const helper = fakeHelper();
  helper.initialAccess = {
    status: "needs_system_permission",
    revision: 1,
    missing: ["screen_recording"],
    guideOpened: false,
  };
  helper.openPermissionGuide.mockImplementation(async () => {
    helper.close(new ComputerUseError("session_stopped"));
    throw new ComputerUseError("session_stopped");
  });
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  expect(await f.json("computer.windows")).toMatchObject({
    ok: false,
    error: { code: "session_stopped", kind: "interrupted" },
  });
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
      kind: "unavailable",
      details: {
        code: "needs_system_permission",
        missing: ["screen_recording"],
        guideOpened: true,
      },
    },
  });
  expect(helper.openPermissionGuide).toHaveBeenCalledTimes(1);
  helper.openPermissionGuide.mockResolvedValueOnce({ status: "authorized", revision: 2 });
  expect(await f.json("computer.windows")).toMatchObject({ ok: true });
  expect(helper.windows).toHaveBeenCalledTimes(1);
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
  const session = await f.bind();
  expect(await f.json("computer.observe", { session, screenshot: true })).toMatchObject(
    error("screenshot_requires_binary"),
  );
  const observed = await f.binary("computer.observe", { session, screenshot: true });
  expect(observed.response).toMatchObject({
    ok: true,
    result: { session, screenshot: { mimeType: "image/png", bytes: png.length } },
  });
  expect(observed.body).toEqual(png);
  expect(await f.json("computer.act", input(session))).toMatchObject({ ok: true });
  const log = JSON.stringify(calls, (_key, value) =>
    value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value,
  );
  expect(log).toContain("type_text");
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

it("stages the override, caller, platform package or Applications helper in source order", async () => {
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
    stage: rs.fn(async () => true),
    applications: [join(home, "Applications")],
  };
  await expect(discovery.discoverHelper({ ...options, envPath, bundledAppPath })).resolves.toBe(
    stagedAppPath,
  );
  expect(options.stage).toHaveBeenLastCalledWith(
    expect.objectContaining({ templatePath: envPath, stagedPath: stagedAppPath }),
  );
  await expect(discovery.discoverHelper({ ...options, bundledAppPath })).resolves.toBe(
    stagedAppPath,
  );
  expect(options.stage).toHaveBeenLastCalledWith(
    expect.objectContaining({ templatePath: bundledAppPath, stagedPath: stagedAppPath }),
  );
  await expect(discovery.discoverHelper(options)).resolves.toBe(stagedAppPath);
  expect(options.stage).toHaveBeenCalledWith(
    expect.objectContaining({ templatePath: platformPath }),
  );
  await rm(platformPath, { recursive: true });
  await expect(discovery.discoverHelper(options)).resolves.toBe(stagedAppPath);
  expect(options.stage).toHaveBeenLastCalledWith(
    expect.objectContaining({ templatePath: application, stagedPath: stagedAppPath }),
  );
  const stagedOnly = { ...options, applications: [], stage: rs.fn() };
  await expect(discovery.discoverHelper(stagedOnly)).resolves.toBe(stagedAppPath);
  expect(stagedOnly.stage).not.toHaveBeenCalled();
  await expect(discovery.discoverHelper({ ...options, stagedAppPath: null })).resolves.toBe(
    application,
  );
  await rm(stagedBinary);
  await expect(discovery.discoverHelper(options)).resolves.toBe(stagedAppPath);
  expect(options.stage).toHaveBeenLastCalledWith(
    expect.objectContaining({ templatePath: application, stagedPath: stagedAppPath }),
  );
  await rm(stagedAppPath, { recursive: true });
  await expect(discovery.discoverHelper(options)).resolves.toBe(stagedAppPath);
  expect(options.stage).toHaveBeenLastCalledWith(
    expect.objectContaining({ templatePath: application, stagedPath: stagedAppPath }),
  );
  const pinned = { ...options, bundledAppPath: stagedAppPath, strictBundledAppPath: true };
  await expect(discovery.discoverHelper(pinned)).rejects.toMatchObject({
    code: "computer_use_helper_missing",
  });
  await symlink(application, stagedAppPath, "junction");
  await expect(discovery.discoverHelper(pinned)).rejects.toMatchObject({
    code: "computer_use_helper_missing",
  });
  await expect(discovery.discoverHelper(options)).resolves.toBe(stagedAppPath);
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
  const info = () => host.info().then(({ capability }) => capability.state);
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
  const session = await f.bind();
  expect(await f.json("computer.act", input(session))).toMatchObject({
    ok: false,
    error: {
      code: "window_focus_unavailable",
      message: expect.stringMatching(/Focus that window.*click or set_value/),
    },
  });
});

it("discards oversized screenshots and tells the agent to observe after an unknown outcome", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  const oversize = Buffer.alloc(PNG_LIMIT + 1);
  helper.observe.mockResolvedValueOnce({
    binding: nativeId,
    tree,
    truncated: false,
    screenshot: {
      mimeType: "image/png",
      bytes: oversize.length,
      width: 2,
      height: 2,
      png: oversize,
    },
  });
  expect(await f.binary("computer.observe", { session, screenshot: true })).toMatchObject({
    response: error("output_too_large"),
    body: Buffer.alloc(0),
  });
  helper.act.mockRejectedValueOnce(new ComputerUseError("action_outcome_unknown"));
  expect(await f.json("computer.act", input(session))).toMatchObject({
    ok: false,
    error: { code: "action_outcome_unknown", message: expect.stringContaining("Observe again") },
  });
  expect(await f.json("computer.act", input(session))).toMatchObject({ ok: true });
  expect(helper.act).toHaveBeenCalledTimes(2);
});

it("refuses actionId and the removed actions as invalid_request", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  for (const args of [
    { ...input(session), actionId: randomUUID() },
    { session, action: "press", element: "e1" },
    { session, action: "increment", element: "e1" },
    { session, action: "move", x: 1, y: 1 },
    { binding: session, action: "type_text", text },
  ])
    expect(await f.json("computer.act", args)).toMatchObject(error("invalid_request"));
  expect(
    await f.json("computer.act", { session, steps: [{ type: "click", element: 1 }] }),
  ).toMatchObject({
    ok: true,
  });
  expect(helper.act).toHaveBeenLastCalledWith(
    {
      binding: nativeId,
      steps: [{ type: "click", element: 1 }],
    },
    expect.not.objectContaining({ owner: expect.anything() }),
  );
});

it("names the occluding app in the device response and carries its metadata", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  const code = "window_occluded";
  const recovery = "Ask the person to clear the covering window, then observe the target again.";
  const occluder = {
    pid: 123,
    bundleId: "com.apple.accessibility.universalAccessAuthWarn",
    app: "universalAccessAuthWarn",
    layer: 3,
    window: 18,
    bounds: [-200, 50, 120, 100],
  } satisfies NonNullable<ComputerUseError["occluder"]>;
  helper.act.mockRejectedValueOnce(new ComputerUseError(code, { occluder }));
  expect(await f.json("computer.act", input(session))).toEqual({
    type: "response",
    ok: false,
    error: {
      code,
      kind: "blocked",
      message: expect.stringContaining("resolve the macOS permission alert"),
      details: { code, occluder },
    },
  });
  const alert = /macOS permission alert/;
  const noBundle = {
    pid: 124,
    app: "universalAccessAuthWarn",
    layer: 0,
    window: 19,
    bounds: [0, 0, 461, 181],
  } satisfies NonNullable<ComputerUseError["occluder"]>;
  helper.act.mockRejectedValueOnce(new ComputerUseError(code, { occluder: noBundle }));
  expect(await f.json("computer.act", input(session))).toMatchObject({
    error: { message: expect.stringMatching(alert) },
  });
  const sameName = { ...occluder, bundleId: "com.example.universalAccessAuthWarn" };
  helper.act.mockRejectedValueOnce(new ComputerUseError(code, { occluder: sameName }));
  expect(await f.json("computer.act", input(session))).toMatchObject({
    error: { message: expect.not.stringMatching(alert) },
  });
  const other = { ...occluder, bundleId: "com.apple.TextEdit", app: "TextEdit", layer: 0 };
  helper.act.mockRejectedValueOnce(new ComputerUseError(code, { occluder: other }));
  expect(await f.json("computer.act", input(session))).toMatchObject({
    error: {
      message:
        'Ask the person to move the covering window from "TextEdit", then observe the target again.',
      details: { code, occluder: other },
    },
  });
  helper.act.mockRejectedValueOnce(new ComputerUseError(code));
  expect(await f.json("computer.act", input(session))).toEqual({
    type: "response",
    ok: false,
    error: { code, kind: "blocked", message: recovery, details: { code } },
  });
});

it("ends a session after 3 idle minutes and closes the helper with the last one", async () => {
  rs.useFakeTimers();
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const host = new ComputerUseHost({ discover: discoverHelper });
    cleanups.push(() => host.disconnect());
    const bound = async (window: number) =>
      ((await runHost(host, "computer.bind", { window })) as { result: { session: string } }).result
        .session;
    const first = await bound(1);
    const second = await bound(2);
    await rs.advanceTimersByTimeAsync(2 * 60_000);
    expect(await runHost(host, "computer.observe", { session: second })).toMatchObject({
      ok: true,
    });
    await rs.advanceTimersByTimeAsync(60_000);
    expect(await runHost(host, "computer.act", input(first))).toMatchObject(
      error("session_expired"),
    );
    expect(helper.unbind).toHaveBeenCalledTimes(1);
    expect(helper.closed).toBe(false);
    await rs.advanceTimersByTimeAsync(2 * 60_000 - 1);
    expect(helper.closed).toBe(false);
    await rs.advanceTimersByTimeAsync(1);
    expect(helper.closed).toBe(true);
    expect(await runHost(host, "computer.observe", { session: second })).toMatchObject(
      error("session_expired"),
    );
  } finally {
    rs.useRealTimers();
  }
});

it("holds observe and idle cleanup behind the native reply to a timed-out act", async () => {
  rs.useFakeTimers();
  const host = new ComputerUseHost({ idleMs: 1000 });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const bind = async (window: number) => {
      const result = await runHost(host, "computer.bind", { window });
      if (!result.ok) throw new Error(result.error.code);
      return (result.result as { session: string }).session;
    };
    const expired = await bind(1);
    await rs.advanceTimersByTimeAsync(500);
    const active = await bind(2);
    let reply!: () => void;
    helper.act.mockImplementationOnce(async (_params?: unknown, options?: RequestOptions) => {
      options!.onTimeout!(new ComputerUseError("action_outcome_unknown"));
      await new Promise<void>((resolve) => {
        reply = resolve;
      });
      return { binding: nativeId, dispatched: true, completedSteps: 1 };
    });
    const act = runHost(host, "computer.act", input(active));
    await rs.advanceTimersByTimeAsync(500);
    const observe = runHost(host, "computer.observe", { session: active });
    await rs.advanceTimersByTimeAsync(0);
    expect(helper.unbind).not.toHaveBeenCalled();
    expect(helper.observe).not.toHaveBeenCalled();
    expect(helper.closed).toBe(false);

    reply();
    expect(await act).toMatchObject(error("action_outcome_unknown"));
    expect(await observe).toMatchObject({ ok: true });
    expect(helper.unbind).toHaveBeenCalledTimes(1);
    expect(await runHost(host, "computer.observe", { session: expired })).toMatchObject(
      error("session_expired"),
    );
    expect(await runHost(host, "computer.observe", { session: active })).toMatchObject({
      ok: true,
    });
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("delivers a new session whose bind reply came after the deadline, and leaves the others alone", async () => {
  const host = new ComputerUseHost();
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const session = async (window: number) => {
      const result = await runHost(host, "computer.bind", { window });
      if (!result.ok) throw new Error(result.error.code);
      return (result.result as { session: string }).session;
    };
    const other = await session(2);
    const reused = await session(3);
    const late = async (id: number, options?: RequestOptions) => {
      options!.onTimeout!(new ComputerUseError("request_timeout"));
      return { binding: nativeId, window: { ...window, window: id, bounds: [...window.bounds] } };
    };
    helper.bind.mockImplementationOnce(late);
    const created = await runHost(host, "computer.bind", { window: 1 });
    expect(created).toMatchObject({ ok: true, result: { session: expect.stringMatching(/^s/) } });
    const fresh = (created as { result: { session: string } }).result.session;
    expect(fresh).not.toBe(other);
    expect(await runHost(host, "computer.observe", { session: fresh })).toMatchObject({ ok: true });

    helper.bind.mockImplementationOnce(late);
    expect(await runHost(host, "computer.bind", { window: 3 })).toMatchObject(
      error("request_timeout"),
    );
    for (const id of [reused, other])
      expect(await runHost(host, "computer.observe", { session: id })).toMatchObject({ ok: true });
    expect(helper.unbind).not.toHaveBeenCalled();
    expect(helper.closed).toBe(false);
  } finally {
    host.disconnect();
  }
});

it("retries a failed idle unbind before another bind and keeps other sessions", async () => {
  rs.useFakeTimers();
  const host = new ComputerUseHost({ idleMs: 1000 });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const first = await runHost(host, "computer.bind", { window: 1 });
    await rs.advanceTimersByTimeAsync(500);
    const second = await runHost(host, "computer.bind", { window: 2 });
    if (!first.ok || !second.ok) throw new Error("bind failed");
    const a = (first.result as { session: string }).session;
    const b = (second.result as { session: string }).session;
    helper.unbind.mockRejectedValueOnce(new ComputerUseError("internal_error"));
    await rs.advanceTimersByTimeAsync(500);
    expect(await runHost(host, "computer.observe", { session: a })).toMatchObject(
      error("session_expired"),
    );
    expect(helper.unbind).toHaveBeenCalledTimes(2);
    const again = await runHost(host, "computer.bind", { window: 1 });
    expect(again).toMatchObject({ ok: true, result: { session: expect.stringMatching(/^s/) } });
    expect((again as { result: { session: string } }).result.session).not.toBe(a);
    await rs.advanceTimersByTimeAsync(250);
    expect(await runHost(host, "computer.observe", { session: b })).toMatchObject({
      ok: true,
    });
    expect(await runHost(host, "computer.bind", { window: 1 })).toMatchObject({
      ok: true,
    });
    await rs.advanceTimersByTimeAsync(750);
    expect(helper.unbind).toHaveBeenCalledTimes(2);
    expect(helper.closed).toBe(false);
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("dispatches a sibling observation while an idle unbind waits for its reply", async () => {
  rs.useFakeTimers();
  const host = new ComputerUseHost();
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    await runHost(host, "computer.bind", { window: 1 });
    await rs.advanceTimersByTimeAsync(179_999);
    const bound = await runHost(host, "computer.bind", { window: 2 });
    if (!bound.ok) throw new Error(bound.error.code);
    const { session } = bound.result as { session: string };
    const release = deferred<Results["unbind"]>();
    helper.unbind.mockReturnValueOnce(release.promise);
    await rs.advanceTimersByTimeAsync(1);
    expect(helper.unbind).toHaveBeenCalledTimes(1);
    const read = runHost(host, "computer.observe", { session });
    await rs.advanceTimersByTimeAsync(0);
    const dispatched = helper.observe.mock.calls.length;
    release.resolve({ binding: nativeId, released: true });
    expect(await read).toMatchObject({ ok: true, result: { session } });
    expect(dispatched).toBe(1);
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("admits a bind at the session limit as soon as one idle unbind succeeds", async () => {
  rs.useFakeTimers();
  const host = new ComputerUseHost({ idleMs: 1000 });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const bind = (window: number) => runHost(host, "computer.bind", { window });
    await bind(1);
    await bind(2);
    await rs.advanceTimersByTimeAsync(500);
    for (let window = 3; window <= 8; window++) await bind(window);
    const first = deferred<Results["unbind"]>();
    const second = deferred<Results["unbind"]>();
    helper.unbind.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await rs.advanceTimersByTimeAsync(500);
    expect(helper.unbind).toHaveBeenCalledTimes(2);
    const ninth = bind(9);
    await rs.advanceTimersByTimeAsync(0);
    expect(helper.bind).toHaveBeenCalledTimes(8);
    second.resolve({ binding: nativeId, released: true });
    expect(await ninth).toMatchObject({ ok: true });
    first.resolve({ binding: nativeId, released: true });
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("closes the helper when the last live session expires during an idle unbind", async () => {
  rs.useFakeTimers();
  const host = new ComputerUseHost({ idleMs: 1000 });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    await runHost(host, "computer.bind", { window: 1 });
    await rs.advanceTimersByTimeAsync(500);
    await runHost(host, "computer.bind", { window: 2 });
    const release = deferred<Results["unbind"]>();
    helper.unbind.mockReturnValueOnce(release.promise);
    await rs.advanceTimersByTimeAsync(500);
    expect(helper.unbind).toHaveBeenCalledTimes(1);
    expect(helper.closed).toBe(false);
    await rs.advanceTimersByTimeAsync(500);
    expect(helper.closed).toBe(true);
    expect(helper.unbind).toHaveBeenCalledTimes(1);
    release.resolve({ binding: nativeId, released: true });
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("keeps the replacement binding when its bind was queued ahead of an idle unbind retry", async () => {
  rs.useFakeTimers();
  const host = new ComputerUseHost({ idleMs: 1000 });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const first = await runHost(host, "computer.bind", { window: 1 });
    await rs.advanceTimersByTimeAsync(500);
    const sibling = await runHost(host, "computer.bind", { window: 2 });
    if (!first.ok || !sibling.ok) throw new Error("bind failed");
    const old = (first.result as { session: string }).session;
    let reject!: (error: ComputerUseError) => void;
    helper.unbind.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    await rs.advanceTimersByTimeAsync(500);
    expect(helper.unbind).toHaveBeenCalledTimes(1);
    const rebind = runHost(host, "computer.bind", { window: 1 });
    await rs.advanceTimersByTimeAsync(0);
    expect(helper.bind).toHaveBeenCalledTimes(2);
    reject(new ComputerUseError("internal_error"));
    const replacement = await rebind;
    if (!replacement.ok) throw new Error(replacement.error.code);
    const { session } = replacement.result as { session: string };
    expect(session).not.toBe(old);
    expect(await runHost(host, "computer.observe", { session })).toMatchObject({ ok: true });
    expect(await runHost(host, "computer.observe", { session: old })).toMatchObject(
      error("session_expired"),
    );
    expect(helper.unbind).toHaveBeenCalledTimes(1);
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("expires an idle session even while the next call is held at its audit write", async () => {
  rs.useFakeTimers();
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const host = new ComputerUseHost();
    cleanups.push(() => host.disconnect());
    const bound = await runHost(host, "computer.bind", { window: 1 });
    if (!bound.ok) throw new Error(bound.error.code);
    await rs.advanceTimersByTimeAsync(150_000);
    const pending = host.prepare("computer.observe", peer, {
      session: (bound.result as { session: string }).session,
    })!;
    await rs.advanceTimersByTimeAsync(29_999);
    expect(helper.closed).toBe(false);
    await rs.advanceTimersByTimeAsync(1);
    expect(helper.closed).toBe(true);
    expect((await pending.run()).response).toMatchObject(error("session_expired"));
    pending.release();
  } finally {
    rs.useRealTimers();
  }
});

it("keeps a listing-only helper until three minutes after the last listing", async () => {
  rs.useFakeTimers();
  const host = new ComputerUseHost();
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    for (let i = 0; i < 3; i++) {
      expect(await runHost(host, "computer.windows")).toMatchObject({ ok: true });
      await rs.advanceTimersByTimeAsync(100_000);
      expect(helper.closed).toBe(false);
    }
    await rs.advanceTimersByTimeAsync(80_000);
    expect(helper.closed).toBe(true);
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("expires a queued call at its deadline and preserves the order of later calls", async () => {
  rs.useFakeTimers();
  const host = new ComputerUseHost();
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    helper.initialAccess = {
      status: "needs_system_permission",
      revision: 1,
      missing: ["accessibility"],
      guideOpened: false,
    };
    const auditing = host.prepare("computer.windows", peer, {})!;
    const expired = rs.fn();
    void runHost(host, "computer.windows").then(expired);
    await rs.advanceTimersByTimeAsync(44_999);
    expect(expired).not.toHaveBeenCalled();
    const first = host.prepare("computer.bind", peer, { window: 1 })!;
    const second = runHost(host, "computer.bind", { window: 2 });
    await rs.advanceTimersByTimeAsync(1);
    expect(expired.mock.calls).toMatchObject([[error("request_timeout")]]);
    expect(mock.launch).not.toHaveBeenCalled();
    expect((await auditing.run()).response).toMatchObject(error("request_timeout"));
    auditing.release();
    expect(helper.bind).not.toHaveBeenCalled();
    expect(helper.openPermissionGuide).not.toHaveBeenCalled();
    helper.initialAccess = { status: "authorized", revision: 2 };
    expect((await first.run()).response.ok).toBe(true);
    first.release();
    expect((await second).ok).toBe(true);
    expect(helper.bind.mock.calls.map(([id]) => id)).toEqual([1, 2]);
    expect(helper.windows).not.toHaveBeenCalled();
    expect(helper.openPermissionGuide).not.toHaveBeenCalled();
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it.each([
  "discovery",
  "launch",
  "guide",
])("bounds helper readiness while waiting for %s", async (phase) => {
  rs.useFakeTimers();
  const host = new ComputerUseHost();
  try {
    const helper = fakeHelper();
    helper.initialAccess = {
      status: "needs_system_permission",
      revision: 1,
      missing: ["accessibility"],
      guideOpened: false,
    };
    let finish!: () => void;
    const promise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    if (phase === "discovery")
      mock.discover.mockImplementationOnce(async () => {
        await promise;
        return "/fake/Rome Computer Use.app";
      });
    mock.launch.mockImplementationOnce(async () => {
      if (phase === "launch") await promise;
      return helper;
    });
    helper.openPermissionGuide.mockImplementationOnce(async () => {
      await promise;
      return { status: "authorized", revision: 2 };
    });
    const first = host.prepare("computer.windows", peer, {})!;
    const reply = rs.fn();
    void runHost(host, "computer.windows").then(reply);
    await rs.advanceTimersByTimeAsync(40_000);
    first.release();
    await rs.advanceTimersByTimeAsync(4_999);
    expect(reply).not.toHaveBeenCalled();
    await rs.advanceTimersByTimeAsync(1);
    expect(reply.mock.calls).toMatchObject([[error("request_timeout")]]);
    finish();
    await rs.advanceTimersByTimeAsync(0);
    expect(mock.launch).toHaveBeenCalledTimes(phase === "discovery" ? 0 : 1);
    if (phase !== "discovery") expect(mock.launch.mock.calls[0][0].startupTimeoutMs).toBe(5_000);
    expect(helper.openPermissionGuide).toHaveBeenCalledTimes(phase === "guide" ? 1 : 0);
    expect(helper.windows).not.toHaveBeenCalled();
    if (phase === "launch") expect(helper.closed).toBe(true);
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("keeps the permission guide closed when an action reports a missing grant after its deadline", async () => {
  let now = 0;
  const host = new ComputerUseHost({ now: () => now });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const bound = await runHost(host, "computer.bind", { window: 1 });
    if (!bound.ok) throw new Error(bound.error.code);
    const { session } = bound.result as { session: string };
    helper.act.mockImplementationOnce(async () => {
      now += 45_000;
      throw new ComputerUseError("accessibility_permission_required", { completedSteps: 0 });
    });
    const reply = await runHost(host, "computer.act", input(session));
    expect(helper.openPermissionGuide).not.toHaveBeenCalled();
    expect(reply).toMatchObject({ error: { details: { completedSteps: 0 } } });
  } finally {
    host.disconnect();
  }
});

it("keeps the last listing's idle deadline across a background permission change", async () => {
  rs.useFakeTimers();
  const host = new ComputerUseHost();
  try {
    const helper = fakeHelper();
    let update!: (access: Results["access_status"]) => void;
    helper.accessStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        update = resolve;
      }),
    );
    mock.launch.mockResolvedValue(helper);
    expect((await runHost(host, "computer.windows")).ok).toBe(true);
    await rs.advanceTimersByTimeAsync(179_000);
    update({
      status: "needs_system_permission",
      revision: 2,
      missing: ["accessibility"],
      guideOpened: false,
    });
    await rs.advanceTimersByTimeAsync(999);
    expect(helper.closed).toBe(false);
    await rs.advanceTimersByTimeAsync(1);
    expect(helper.closed).toBe(true);
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("closes a helper that no bind followed within 3 minutes", async () => {
  rs.useFakeTimers();
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const host = new ComputerUseHost({ discover: discoverHelper });
    cleanups.push(() => host.disconnect());
    expect(await runHost(host, "computer.windows")).toMatchObject({ ok: true });
    await rs.advanceTimersByTimeAsync(3 * 60_000 - 1);
    expect(helper.closed).toBe(false);
    await rs.advanceTimersByTimeAsync(1);
    expect(helper.closed).toBe(true);
  } finally {
    rs.useRealTimers();
  }
});

it("reports an unstaged bundled helper before opt-in without discovering or probing it", async () => {
  const ensureHelper = rs.fn(async () => true);
  const probePermissions = rs.fn(async () => true);
  mock.installed.mockReturnValue(undefined);
  const host = new ComputerUseHost({ ensureHelper, helperAvailable: () => true, probePermissions });
  expect(await host.info()).toMatchObject({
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
  const info = () => host.info().then(({ capability }) => capability.state);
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
  const info = () => host.info().then(({ capability }) => capability.state);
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
  const info = () => host.info().then(({ capability }) => capability.state);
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
  const info = host.info();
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
  const info = host.info();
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
  await expect.poll(async () => (await host.info()).capability.state).toBe("on");
  now += 30_001;
  probePermissions.mockRejectedValueOnce(new ComputerUseError("request_timeout"));
  expect((await host.info()).capability.state).toBe("on");
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(2);
  expect((await host.info()).capability.state).toBe("on");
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
  expect((await host.info()).capability.state).toBe("on");
  await settle();
  expect(mock.codesign).toHaveBeenCalledTimes(1);
  expect(ensureHelper.mock.calls).toEqual([[]]);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(permissionCache.peek(app)).toBe(cached);
  expect((await host.info()).capability.state).toBe("on");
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

it.each([
  "request_timeout",
  "connection_closed",
] as const)("reports a helper lost to %s to the running call and expires every session", async (code) => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const host = new ComputerUseHost();
  try {
    const sessions: string[] = [];
    for (const window of [1, 2]) {
      const bound = await runHost(host, "computer.bind", { window });
      if (!bound.ok) throw new Error(bound.error.code);
      sessions.push((bound.result as { session: string }).session);
    }
    helper.act.mockImplementationOnce(async (_params?: unknown, options?: RequestOptions) => {
      const uncertain = new ComputerUseError("action_outcome_unknown");
      if (code === "request_timeout") options!.onTimeout!(uncertain);
      helper.close(new ComputerUseError(code));
      throw uncertain;
    });
    expect(await runHost(host, "computer.act", input(sessions[0]!))).toMatchObject({
      error: { kind: "interrupted", details: { code } },
    });
    for (const session of sessions)
      expect(await runHost(host, "computer.observe", { session })).toMatchObject({
        error: { kind: "stale", details: { code: "session_expired" } },
      });
    expect(helper.observe).not.toHaveBeenCalled();
  } finally {
    host.disconnect();
  }
});

it("reports an idle helper's exit as stale on the next call", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  helper.close();
  expect(await f.json("computer.act", input(session))).toMatchObject({
    error: { kind: "stale", code: "session_expired" },
  });
  expect(helper.act).not.toHaveBeenCalled();
});

it("expires an audited batch before dispatch and preserves the index of a failing step", async () => {
  const helper = fakeHelper();
  let now = 1000;
  const host = new ComputerUseHost({
    now: () => now,
    discover: async () => "/fake/Rome Computer Use.app",
    launch: async () => helper as unknown as ComputerUseBridge,
  });
  try {
    const bound = await runHost(host, "computer.bind", { window: 1 });
    if (!bound.ok) throw new Error("bind failed");
    const { session } = bound.result as { session: string };
    const args = {
      session,
      steps: [
        { type: "key_press", key: "cmd+s" },
        { type: "perform", element: 2, action: "AXShowMenu" },
      ],
    };
    const late = host.prepare("computer.act", peer, args)!;
    now += 46_000;
    expect((await late.run()).response).toMatchObject(error("request_timeout"));
    late.release();
    expect(helper.act).not.toHaveBeenCalled();
    helper.act.mockRejectedValueOnce(
      new ComputerUseError("action_unavailable", { completedSteps: 1 }),
    );
    expect(await runHost(host, "computer.act", args)).toMatchObject({
      error: { details: { completedSteps: 1, failedStep: 1 } },
    });
    expect(helper.act).toHaveBeenCalledTimes(1);
    for (const code of ["element_unavailable", "capture_limit"] as const) {
      helper.act.mockRejectedValueOnce(new ComputerUseError(code, { completedSteps: 2 }));
      const result = await runHost(host, "computer.act", { ...args, observe: true });
      expect(result.ok ? undefined : result.error.details).toEqual({
        code,
        completedSteps: 2,
        failedPhase: "observe",
      });
    }
  } finally {
    host.disconnect();
  }
});
