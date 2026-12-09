import { computerRefusal } from "./refusal.js";
import { afterAll, afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fs from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ComputerUseBridge } from "./bridge.js";
import { DeviceConnector } from "../connector.js";
import type { ActionRequest } from "../actions.js";
import { ComputerUseHost } from "./host.js";
import { encodeFrame, FrameDecoder } from "./frames.js";
import { APP_NAME, MIN_AGENT_BUILD, stagedHelperPath } from "./launch.js";
import type { ComputerUseError, JsonObject, RequestParams } from "./protocol.js";
import { stageComputerUseHelper } from "./staging.js";

const instance = "A980C63A-8313-47D8-AC0F-9E26D01236E1";
const binding = "5B49A753-ABA1-476C-A4F0-CE6155BEF144";
const tree = '1 AXButton {"actions":["AXPress"]}';
const observation = { binding, tree, truncated: false };
const action = { binding, steps: [{ type: "click" as const, element: 1 }] };
const access = { status: "authorized", revision: 1 } as const;
const tempRoot = process.platform === "darwin" ? "/private/tmp" : "/tmp";
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

type HandshakeMode = "normal" | "legacy" | "stall" | "outdated" | "retiring" | "drop";
type LaunchOptions = Parameters<typeof ComputerUseBridge.launch>[0];

/** A private run folder like the one the helper keeps for its socket. */
function runDirectory(): string {
  const directory = mkdtempSync(join(tempRoot, "rcu-run-"));
  chmodSync(directory, 0o700);
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** A fake bundle that verifyHelperBundle accepts with an injected signature check. */
function fakeBundle(build: number): string {
  const app = join(runDirectory(), "Rome Computer Use.app");
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(app, "Contents", "MacOS", "RomeComputerUse"), "", { mode: 0o755 });
  writeFileSync(
    join(app, "Contents", "Info.plist"),
    `<plist><dict><key>CFBundleVersion</key>\n  <string>${build}</string></dict></plist>`,
  );
  return app;
}

function mockHelper(
  options: {
    handshake?: HandshakeMode;
    build?: number;
    socketMode?: number;
    autoStatus?: boolean;
    autoStart?: boolean;
  } = {},
) {
  const events = new EventEmitter();
  const sockets = new WeakMap<JsonObject, Socket>();
  const stalled = new Set<unknown>();
  const received: JsonObject[] = [];
  const stateDir = runDirectory();
  const socketPath = join(stateDir, "helper.sock");
  let client: Socket | undefined;
  let server: Server | undefined;
  let connections = 0;

  function reply(request: JsonObject, result: JsonObject, png?: Buffer) {
    stalled.delete(request.id);
    sockets.get(request)?.write(encodeFrame({ v: 1, id: request.id, ok: true, result }, png));
  }

  async function listen() {
    server = createServer((socket) => {
      client = socket;
      connections++;
      socket.on("error", () => {});
      socket.once("close", () => events.emit("closed"));
      const decoder = new FrameDecoder((request) => () => {
        sockets.set(request, socket);
        received.push(request);
        switch (request.method) {
          case "hello": {
            if (options.handshake === "stall") break;
            if (options.handshake === "drop") {
              socket.destroy();
              server?.close();
              server = undefined;
              break;
            }
            if (options.handshake === "outdated" || options.handshake === "retiring") {
              socket.end(
                encodeFrame({
                  v: 1,
                  id: request.id,
                  ok: false,
                  error: { code: "helper_outdated" },
                }),
              );
              // With no window bound, a retiring helper exits right after refusing.
              if (options.handshake === "retiring") {
                server?.close();
                server = undefined;
                rmSync(socketPath, { force: true });
              }
              break;
            }
            const params = request.params as RequestParams["hello"];
            reply(request, {
              ...(options.handshake === "legacy" ? {} : { sessionApi: 5 }),
              instance,
              helperPid: process.pid,
              locale: "en",
              build: options.build ?? Math.max(MIN_AGENT_BUILD, params.build ?? 0),
              ...(params.includeAccess && { access }),
            });
            break;
          }
          case "access_status":
            if (options.autoStatus !== false) reply(request, access);
            break;
          default:
            if (request.queueWaitMs && options.autoStart !== false)
              socket.write(encodeFrame({ v: 1, id: request.id, event: "started" }));
            stalled.add(request.id);
        }
        events.emit(String(request.method), request);
      });
      socket.on("data", (data: Buffer) => decoder.push(data));
    });
    server.listen(socketPath);
    await once(server, "listening");
    chmodSync(socketPath, options.socketMode ?? 0o600);
  }

  const launcher = rs.fn(async () => {
    if (!server) await listen();
  });
  cleanups.push(() => {
    client?.destroy();
    server?.close();
  });

  async function start(launchOptions: Partial<LaunchOptions> = {}) {
    const bridge = await ComputerUseBridge.launch({ socketPath, launcher, ...launchOptions });
    cleanups.push(() => bridge.close());
    return bridge;
  }

  return {
    start,
    listen,
    launcher,
    received,
    reply,
    socketPath,
    stateDir,
    write: (bytes: Buffer) => client?.write(bytes),
    /** Writes the last bytes and closes the helper's side, as a helper that exits does. */
    end: (bytes: Buffer) => client?.end(bytes),
    disconnect: () => client?.destroy(),
    started: (request: JsonObject) =>
      sockets.get(request)?.write(encodeFrame({ v: 1, id: request.id, event: "started" })),
    stop: () => {
      client?.destroy();
      server?.close();
      server = undefined;
    },
    get open() {
      return Boolean(client && !client.destroyed && !client.closed);
    },
    /** Resolves once the helper side of the latest connection closes. */
    closed: () => (client?.closed ? Promise.resolve() : once(events, "closed").then(() => {})),
    on: (method: string, listener: (request: JsonObject) => void) => events.on(method, listener),
    next: async (method: string) => (await once(events, method))[0] as JsonObject,
    get connections() {
      return connections;
    },
  };
}

async function hostsOnSharedWorker() {
  const helper = mockHelper({ autoStatus: false, autoStart: false });
  const first = await helper.start();
  const bridge = await helper.start({ includeAccess: true });
  const host = new ComputerUseHost({
    discover: async () => "/mock.app",
    launch: async () => bridge,
    setOptedIn: () => {},
  });
  async function run(method: string, args: JsonObject) {
    const slot = host.prepare(`computer.${method}`, instance, args)!;
    try {
      return (await slot.run()).response;
    } finally {
      slot.release();
    }
  }
  const window = {
    window: 1,
    appName: "Notes",
    bundleName: "Notes",
    bundleId: "com.apple.Notes",
    title: "Notes",
    bounds: [0, 0, 10, 10],
  };
  async function bind(id: number, nativeBinding: string) {
    const nextBind = helper.next("bind");
    const bound = run("bind", { window: id });
    helper.reply(await nextBind, { binding: nativeBinding, window: { ...window, window: id } });
    const response = await bound;
    if (!response.ok) throw new Error(response.error.code);
    return (response.result as { session: string }).session;
  }
  return { helper, first, host, run, window, bind };
}

describe("Computer Use Unix socket bridge", () => {
  it("joins the user's helper with no launch secret and closes idempotently", async () => {
    const helper = mockHelper();
    const bridge = await helper.start();
    expect(helper.launcher).toHaveBeenCalledTimes(1);
    expect(helper.received[0]).toMatchObject({ method: "hello", params: { sessionApi: 5 } });
    expect(helper.received[0].params).not.toHaveProperty("nonce");
    expect(helper.received[0].params).not.toHaveProperty("proof");
    expect(bridge.instanceId).toBe(instance);
    expect(bridge.helperPid).toBe(process.pid);
    expect(bridge.build).toBe(MIN_AGENT_BUILD);
    expect(bridge.closed).toBe(false);
    expect(await bridge.accessStatus()).toEqual(access);
    expect(helper.received[1]).not.toHaveProperty("params");
    const next = helper.next("windows");
    const pending = expect(bridge.windows()).rejects.toMatchObject({ code: "connection_closed" });
    await next;
    const errors: unknown[] = [];
    bridge.onDisconnect((error) => errors.push(error));
    bridge.close();
    bridge.close();
    await pending;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ code: "connection_closed" });
    expect(bridge.closed).toBe(true);
    await expect(bridge.accessStatus()).rejects.toMatchObject({ code: "connection_closed" });
    await helper.closed();
    // The run folder and the helper stay for the user's other hosts.
    expect(existsSync(helper.socketPath)).toBe(true);
  });

  it("joins a running helper without starting it, and each host gets its own connection", async () => {
    const helper = mockHelper();
    await helper.listen();
    const first = await helper.start();
    const second = await helper.start();
    expect(helper.launcher).not.toHaveBeenCalled();
    expect(helper.connections).toBe(2);
    first.close();
    expect(second.closed).toBe(false);
    expect(await second.accessStatus()).toEqual(access);
  });

  it("sends promptCode alongside the staged build in hello", async () => {
    const helper = mockHelper();
    await helper.start({ appPath: fakeBundle(MIN_AGENT_BUILD), verifyBundle: () => {} });
    expect(helper.received[0]).toMatchObject({
      method: "hello",
      params: { build: MIN_AGENT_BUILD, promptCode: true },
    });
  });

  it.runIf(process.platform === "darwin")(
    "reads the staged build from a binary Info.plist",
    async () => {
      const appPath = fakeBundle(MIN_AGENT_BUILD);
      execFileSync("/usr/bin/plutil", [
        "-convert",
        "binary1",
        join(appPath, "Contents/Info.plist"),
      ]);
      const helper = mockHelper();
      await helper.start({ appPath, verifyBundle: () => {} });
      expect(helper.received[0]).toMatchObject({ params: { build: MIN_AGENT_BUILD } });
    },
  );

  it("refuses a signed private helper before starting it and gives the caller an update hint", async () => {
    const helper = mockHelper();
    const verifyBundle = rs.fn();
    expect(MIN_AGENT_BUILD).toBeGreaterThan(10);
    const outdatedBuilds = [3, 7, 8, 9, MIN_AGENT_BUILD - 1];
    for (const build of outdatedBuilds) {
      await expect(
        helper.start({ appPath: fakeBundle(build), verifyBundle }),
      ).rejects.toMatchObject({ code: "unsupported_version" });
    }
    expect(verifyBundle).toHaveBeenCalledTimes(outdatedBuilds.length);
    expect(helper.launcher).not.toHaveBeenCalled();
    expect(computerRefusal("unsupported_version")).toMatchObject({
      error: { kind: "unavailable", message: expect.stringMatching(/update/i) },
    });
  });

  it("kickstarts and retries the whole handshake when an idle helper drops hello", async () => {
    const old = mockHelper({ handshake: "drop" });
    const fresh = mockHelper();
    await old.listen();
    const launcher = rs.fn(async () => {
      await fresh.listen();
      renameSync(fresh.socketPath, old.socketPath);
    });
    const bridge = await ComputerUseBridge.launch({ socketPath: old.socketPath, launcher });
    cleanups.push(() => bridge.close());
    expect(old.received).toHaveLength(1);
    expect(fresh.received).toHaveLength(1);
    expect(launcher).toHaveBeenCalledTimes(1);
    expect(await bridge.accessStatus()).toEqual(access);
  });

  it("waits for a retiring helper to exit and joins the upgrade it starts", async () => {
    const old = mockHelper({ handshake: "retiring" });
    const upgrade = mockHelper();
    let starts = 0;
    const launcher = rs.fn(async () => {
      starts++;
      if (starts === 1) await old.listen();
      else {
        // The next start runs the staged build at the same socket.
        await upgrade.listen();
        renameSync(upgrade.socketPath, old.socketPath);
      }
    });
    const bridge = await ComputerUseBridge.launch({ socketPath: old.socketPath, launcher });
    cleanups.push(() => bridge.close());
    expect(old.received.map(({ method }) => method)).toEqual(["hello"]);
    expect(upgrade.received.map(({ method }) => method)).toEqual(["hello"]);
    expect(launcher).toHaveBeenCalledTimes(2);
    expect(bridge.closed).toBe(false);
  });

  it("refuses with helper_outdated while the old helper still holds another host's window", async () => {
    const helper = mockHelper({ handshake: "outdated" });
    await expect(helper.start({ startupTimeoutMs: 600 })).rejects.toMatchObject({
      code: "helper_outdated",
    });
    expect(helper.received.length).toBeGreaterThan(1);
    expect(helper.received.every(({ method }) => method === "hello")).toBe(true);
  });

  it("times out a start that never brings up the socket and a stalled hello", async () => {
    const socketPath = join(runDirectory(), "helper.sock");
    const launcher = rs.fn(() => {});
    await expect(
      ComputerUseBridge.launch({ socketPath, startupTimeoutMs: 1_300, launcher }),
    ).rejects.toMatchObject({ code: "startup_timeout" });
    // A helper that is still coming up gets one start per second, not one per poll.
    expect(launcher.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(launcher.mock.calls.length).toBeLessThanOrEqual(3);

    const helper = mockHelper({ handshake: "stall" });
    await expect(helper.start({ handshakeTimeoutMs: 150 })).rejects.toMatchObject({
      code: "request_timeout",
    });
    expect(helper.received).toHaveLength(1);
  });

  it("bounds an asynchronous launcher and aborts it when startup expires", async () => {
    let signal: AbortSignal | undefined;
    await expect(
      ComputerUseBridge.launch({
        socketPath: join(runDirectory(), "helper.sock"),
        startupTimeoutMs: 150,
        launcher: (launch) => {
          signal = launch.signal;
          return new Promise(() => {});
        },
      }),
    ).rejects.toMatchObject({ code: "startup_timeout" });
    expect(signal?.aborted).toBe(true);
  });

  it("rejects an overlong canonical socket path before launch", async () => {
    const root = runDirectory();
    let launched = false;
    await expect(
      ComputerUseBridge.launch({
        socketPath: join(root, "界".repeat(30), "helper.sock"),
        launcher: () => {
          launched = true;
        },
      }),
    ).rejects.toMatchObject({ code: "socket_path_limit" });
    expect(launched).toBe(false);
  });

  it("closes the socket when the handshake is aborted", async () => {
    const helper = mockHelper({ handshake: "stall" });
    const abort = new AbortController();
    const hello = helper.next("hello");
    const pending = helper.start({ signal: abort.signal });
    await hello;
    abort.abort();
    await expect(pending).rejects.toMatchObject({ code: "request_aborted" });
    await helper.closed();
  });

  it("rejects an incorrectly permissioned socket and a non-socket at the same path", async () => {
    const helper = mockHelper({ socketMode: 0o660 });
    await expect(helper.start()).rejects.toMatchObject({ code: "socket_unavailable" });

    const socketPath = join(runDirectory(), "helper.sock");
    writeFileSync(socketPath, "", { mode: 0o600 });
    await expect(
      ComputerUseBridge.launch({ socketPath, launcher: () => {} }),
    ).rejects.toMatchObject({ code: "socket_unavailable" });
  });

  it("refuses a run folder that another user could enter or that was replaced", async () => {
    const open = runDirectory();
    chmodSync(open, 0o755);
    const launcher = rs.fn();
    await expect(
      ComputerUseBridge.launch({ socketPath: join(open, "helper.sock"), launcher }),
    ).rejects.toMatchObject({ code: "unsafe_state_directory" });

    const target = runDirectory();
    const link = `${target}-link`;
    symlinkSync(target, link);
    cleanups.push(() => rmSync(link, { force: true }));
    await expect(
      ComputerUseBridge.launch({ socketPath: join(link, "helper.sock"), launcher }),
    ).rejects.toMatchObject({ code: "unsafe_state_directory" });
    expect(launcher).not.toHaveBeenCalled();
  });

  it("refuses a helper without the window session protocol before using a window", async () => {
    const helper = mockHelper({ handshake: "legacy" });
    await expect(helper.start()).rejects.toMatchObject({ code: "unsupported_version" });
    expect(helper.received.map(({ method }) => method)).toEqual(["hello"]);
  });

  it("refuses a running helper one build below the minimum", async () => {
    const helper = mockHelper({ build: MIN_AGENT_BUILD - 1 });
    await helper.listen();
    await expect(helper.start()).rejects.toMatchObject({ code: "unsupported_version" });
    expect(helper.received.map(({ method }) => method)).toEqual(["hello"]);
    expect(helper.launcher).not.toHaveBeenCalled();
  });

  it.each([
    "session_stopped",
    "permissions_expired",
  ])("ends the connection on %s and reports an act in flight as unknown", async (code) => {
    const helper = mockHelper();
    const bridge = await helper.start();
    const started = helper.next("act");
    const input = expect(bridge.act(action)).rejects.toMatchObject({
      code: "action_outcome_unknown",
    });
    await started;
    const stopped = new Promise((resolve) => bridge.onDisconnect(resolve));
    helper.write(encodeFrame({ v: 1, id: null, ok: false, error: { code } }));
    expect(await stopped).toMatchObject({ code });
    expect(bridge.closed).toBe(true);
    await input;
  });

  it("treats a stopped or resumed notice as an unknown frame", async () => {
    for (const code of ["stopped", "resumed"]) {
      const helper = mockHelper();
      const bridge = await helper.start();
      const ended = new Promise((resolve) => bridge.onDisconnect(resolve));
      helper.write(encodeFrame({ v: 1, id: null, ok: false, error: { code } }));
      expect(await ended).toMatchObject({ code: "invalid_frame" });
    }
  });

  it("requests occluder metadata and retains it on an action failure", async () => {
    const helper = mockHelper();
    const bridge = await helper.start();
    const next = helper.next("act");
    const code = "window_occluded";
    const occluder = {
      pid: 123,
      app: "universalAccessAuthWarn",
      layer: 3,
      window: 18,
      bounds: [0, 0, 1, 1],
    };
    const failure = expect(bridge.act(action)).rejects.toMatchObject({ code, occluder });
    const request = await next;
    expect(request.includeOccluder).toBe(true);
    helper.write(encodeFrame({ v: 1, id: request.id, ok: false, error: { code, occluder } }));
    await failure;
    expect(bridge.closed).toBe(false);
  });

  it("correlates reverse-order replies for different methods and returns a raw screenshot", async () => {
    const helper = mockHelper();
    const bridge = await helper.start();
    const nextWindows = helper.next("windows");
    const nextBind = helper.next("bind");
    const windows = bridge.windows("Notes");
    const bind = bridge.bind(12);
    const [windowsRequest, bindRequest] = await Promise.all([nextWindows, nextBind]);
    expect(windowsRequest.params).toEqual({ application: "Notes" });
    const window = {
      window: 12,
      appName: "Notes",
      bundleName: "Notes",
      bundleId: "com.apple.Notes",
      title: "Notes",
      bounds: [-2, 0, 10, 10],
    };
    helper.reply(bindRequest, { binding, window });
    expect(await bind).toEqual({ binding, window });
    helper.reply(windowsRequest, { windows: [window] });
    expect(await windows).toEqual({ windows: [window] });

    const nextObserve = helper.next("observe");
    const observe = bridge.observe(binding, { element: 1, screenshot: true });
    const observeRequest = await nextObserve;
    expect(observeRequest.params).toEqual({ binding, element: 1, screenshot: true });
    const png = Buffer.alloc(33);
    Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(png);
    png.writeUInt32BE(1, 16);
    png.writeUInt32BE(1, 20);
    const screenshot = { mimeType: "image/png", width: 1, height: 1, bytes: png.length };
    helper.reply(observeRequest, { ...observation, screenshot }, png);
    expect(await observe).toEqual({ ...observation, screenshot: { ...screenshot, png } });

    const nextUnbind = helper.next("unbind");
    const unbind = bridge.unbind(binding);
    const request = await nextUnbind;
    expect(request.params).toEqual({ binding });
    helper.reply(request, { binding, released: true });
    expect(await unbind).toEqual({ binding, released: true });
  });

  it("preserves the completed prefix when the final observation fails", async () => {
    const helper = mockHelper();
    const bridge = await helper.start();
    const next = helper.next("act");
    const failure = expect(bridge.act({ ...action, observe: true })).rejects.toMatchObject({
      code: "capture_failed",
      completedSteps: 1,
    });
    helper.write(
      encodeFrame({
        v: 1,
        id: (await next).id,
        ok: false,
        error: { code: "capture_failed", completedSteps: 1 },
      }),
    );
    await failure;
    expect(bridge.closed).toBe(false);
  });

  it("disconnects when a frozen helper exhausts the unanswered request slots", async () => {
    const helper = mockHelper({ autoStatus: false });
    const bridge = await helper.start();
    const expired = await Promise.all(
      Array.from({ length: 255 }, () =>
        bridge.accessStatus(undefined, { timeoutMs: 15 }).catch((error: unknown) => error),
      ),
    );
    expect(
      expired.every((error) => error instanceof Error && error.message === "request_timeout"),
    ).toBe(true);
    expect(bridge.closed).toBe(false);

    const terminal = {
      code: "connection_closed",
      retryable: false,
      cause: expect.objectContaining({ code: "request_timeout" }),
    };
    const pending = expect(bridge.accessStatus()).rejects.toMatchObject(terminal);
    const disconnected = new Promise((resolve) => bridge.onDisconnect(resolve));
    await expect(bridge.accessStatus()).rejects.toMatchObject(terminal);
    await pending;
    expect(await disconnected).toMatchObject(terminal);
    await expect(bridge.windows()).rejects.toMatchObject(terminal);
    expect(bridge.closed).toBe(true);
    await helper.closed();
  });

  it("reports a socket disconnect even when the run folder cannot be inspected", async () => {
    const helper = mockHelper({ autoStatus: false });
    const bridge = await helper.start();
    const moved = `${helper.stateDir}-moved`;
    cleanups.push(() => rmSync(moved, { recursive: true, force: true }));
    const next = helper.next("access_status");
    const pending = expect(bridge.accessStatus()).rejects.toMatchObject({
      code: "connection_closed",
    });
    await next;
    renameSync(helper.stateDir, moved);
    writeFileSync(helper.stateDir, "");
    expect(() => lstatSync(helper.socketPath, { throwIfNoEntry: false })).toThrow(/ENOTDIR/);
    const disconnected = new Promise((resolve) => bridge.onDisconnect(resolve));
    helper.disconnect();
    await pending;
    expect(await disconnected).toMatchObject({ code: "connection_closed" });
    expect(bridge.closed).toBe(true);
    expect(() => bridge.close()).not.toThrow();
  });

  it("discards late replies, never replays requests, and marks action timeouts as unknown", async () => {
    const helper = mockHelper();
    const bridge = await helper.start();
    const nextAct = helper.next("act");
    const act = bridge.act(action, { timeoutMs: 150 });
    const actRejected = expect(act).rejects.toMatchObject({
      code: "action_outcome_unknown",
      actionOutcomeUnknown: true,
      retryable: false,
      cause: expect.objectContaining({ code: "request_timeout" }),
    });
    const actRequest = await nextAct;
    await actRejected;
    helper.reply(actRequest, { binding, dispatched: true, completedSteps: 1 });

    const nextObserve = helper.next("observe");
    const observe = bridge.observe(binding, { timeoutMs: 150 });
    const observeRejected = expect(observe).rejects.toMatchObject({
      code: "request_timeout",
      retryable: true,
    });
    const observeRequest = await nextObserve;
    await observeRejected;
    helper.reply(observeRequest, observation);

    expect(await bridge.accessStatus()).toEqual(access);
    expect(helper.received.map(({ method }) => method)).toEqual([
      "hello",
      "act",
      "observe",
      "access_status",
    ]);
  });

  it.each(["reply", "disconnect"])("keeps a timed-out host act pending until %s", async (end) => {
    const helper = mockHelper();
    const bridge = await helper.start();
    const request = helper.next("act");
    let timeout!: (error: ComputerUseError) => void;
    const timedOut = new Promise<ComputerUseError>((resolve) => {
      timeout = resolve;
    });
    let finished = false;
    const act = bridge.act(action, { timeoutMs: 15, onTimeout: timeout }).finally(() => {
      finished = true;
    });
    const frame = await request;
    expect(await timedOut).toMatchObject({
      code: "action_outcome_unknown",
      cause: { code: "request_timeout" },
    });
    expect(finished).toBe(false);
    if (end === "reply") {
      helper.reply(frame, { binding, dispatched: true, completedSteps: 1 });
      await expect(act).resolves.toMatchObject({ binding, dispatched: true });
    } else {
      helper.disconnect();
      await expect(act).rejects.toMatchObject({ code: "action_outcome_unknown" });
    }
    expect(finished).toBe(true);
  });

  it("keeps an active call on the same connection when a queued call reports its timeout", async () => {
    const helper = mockHelper({ autoStart: false });
    const bridge = await helper.start();
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const nextAct = helper.next("act");
      const act = bridge.act(action, { timeoutMs: 45_000 }).catch((error: unknown) => error);
      const running = await nextAct;
      helper.started(running);
      const nextWindows = helper.next("windows");
      const windows = bridge
        .windows(undefined, { timeoutMs: 1000 })
        .catch((error: unknown) => error);
      const queued = await nextWindows;
      await rs.advanceTimersByTimeAsync(1001);
      expect(bridge.closed).toBe(false);
      helper.write(
        encodeFrame({ v: 1, id: queued.id, ok: false, error: { code: "queue_timeout" } }),
      );
      expect(await windows).toMatchObject({ code: "queue_timeout" });
      helper.reply(running, { binding, dispatched: true, completedSteps: 1 });
      expect(await act).toMatchObject({ completedSteps: 1 });
      expect(await bridge.accessStatus()).toEqual(access);
    } finally {
      rs.useRealTimers();
    }
  });

  it("preserves both connections when the shared worker answers within the total deadline", async () => {
    const helper = mockHelper({ autoStart: false });
    const first = await helper.start();
    const bridge = await helper.start();
    const timeout = rs.fn();
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const nextAct = helper.next("act");
      const longAct = first.act(action, { timeoutMs: 45_000, onTimeout: timeout });
      const running = await nextAct;
      helper.started(running);
      await first.accessStatus();
      const next = helper.next("windows");
      const waiting = bridge.windows(undefined, { timeoutMs: 30_000, onTimeout: timeout });
      const frame = await next;
      await rs.advanceTimersByTimeAsync(20_000);
      expect(bridge.closed).toBe(false);
      expect(timeout).not.toHaveBeenCalled();
      helper.reply(running, { binding, dispatched: true, completedSteps: 1 });
      await expect(longAct).resolves.toMatchObject({ completedSteps: 1 });
      helper.started(frame);
      helper.reply(frame, { windows: [] });
      await expect(waiting).resolves.toEqual({ windows: [] });

      const queuedAct = helper.next("act");
      const expired = expect(bridge.act(action, { onTimeout: timeout })).rejects.toMatchObject({
        code: "queue_timeout",
      });
      helper.write(
        encodeFrame({
          v: 1,
          id: (await queuedAct).id,
          ok: false,
          error: { code: "queue_timeout" },
        }),
      );
      await expired;
      expect(computerRefusal("queue_timeout")).toMatchObject({ error: { kind: "unavailable" } });
      expect(await bridge.accessStatus()).toEqual(access);
    } finally {
      rs.useRealTimers();
    }
  });

  it.each([
    "observe",
    "bind",
    "unbind",
    "windows",
  ])("refuses a late %s behind another host's act and keeps its session", async (method) => {
    const { helper, first, host, run, window, bind } = await hostsOnSharedWorker();
    try {
      const peerBinding = "1D1BF5FC-A1B7-4C90-B807-0E378F7F3471";
      const nextPeerBind = helper.next("bind");
      const peer = first.bind(4);
      helper.reply(await nextPeerBind, { binding: peerBinding, window: { ...window, window: 4 } });
      await peer;
      const session = await bind(1, binding);
      const witnessBinding = "CC208264-56F9-4DB5-ADA6-C767DD4D8DF5";
      const witness = await bind(3, witnessBinding);
      rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const nextAct = helper.next("act");
      const busy = first.act({ ...action, binding: peerBinding }, { timeoutMs: 45_000 });
      const running = await nextAct;
      helper.started(running);
      const next = helper.next(method);
      const queued = run(
        method,
        method === "bind" ? { window: 2 } : method === "windows" ? {} : { session },
      );
      const frame = await next;
      const queueWait = Number(frame.queueWaitMs);
      const workerFree = 43_900;
      if (queueWait <= workerFree) {
        await rs.advanceTimersByTimeAsync(queueWait);
        helper.write(
          encodeFrame({ v: 1, id: frame.id, ok: false, error: { code: "queue_timeout" } }),
        );
        await queued;
        await rs.advanceTimersByTimeAsync(workerFree - queueWait);
      } else {
        await rs.advanceTimersByTimeAsync(workerFree);
      }
      helper.reply(running, { binding: peerBinding, dispatched: true, completedSteps: 1 });
      await busy;
      if (queueWait > workerFree) {
        helper.started(frame);
        await rs.advanceTimersByTimeAsync(3_200);
        const results: Record<string, JsonObject> = {
          observe: observation,
          bind: { binding, window: { ...window, window: 2 } },
          unbind: { binding, released: true },
          windows: { windows: [] },
        };
        helper.reply(frame, results[method]!);
      }
      expect(await queued).toMatchObject({ error: { kind: "unavailable", code: "queue_timeout" } });
      const nextRead = helper.next("observe");
      const read = run("observe", { session: witness });
      helper.reply(await nextRead, { ...observation, binding: witnessBinding });
      expect(await read).toMatchObject({ ok: true, result: { session: witness, tree } });
    } finally {
      host.disconnect();
      rs.useRealTimers();
    }
  });

  it("releases an idle window when another host finishes a 45-second act", async () => {
    const { helper, first, host, run, bind, window } = await hostsOnSharedWorker();
    const siblingBinding = "CC208264-56F9-4DB5-ADA6-C767DD4D8DF5";
    const peerBinding = "1D1BF5FC-A1B7-4C90-B807-0E378F7F3471";
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const nextPeerBind = helper.next("bind");
      const peer = first.bind(3);
      helper.reply(await nextPeerBind, { binding: peerBinding, window: { ...window, window: 3 } });
      await peer;
      const expired = await bind(1, binding);
      await rs.advanceTimersByTimeAsync(179_999);
      const sibling = await bind(2, siblingBinding);
      const nextAct = helper.next("act");
      const busy = first.act(
        { ...action, binding: peerBinding },
        { timeoutMs: 45_000, budgetMs: 45_000 },
      );
      const running = await nextAct;
      helper.started(running);
      const waiting = new Map<JsonObject, NodeJS.Timeout>();
      const timeouts: number[] = [];
      helper.on("unbind", (frame) => {
        const wait = Number(frame.queueWaitMs);
        waiting.set(
          frame,
          setTimeout(() => {
            waiting.delete(frame);
            timeouts.push(wait);
            helper.write(
              encodeFrame({ v: 1, id: frame.id, ok: false, error: { code: "queue_timeout" } }),
            );
          }, wait),
        );
      });
      const nextRelease = helper.next("unbind");
      await rs.advanceTimersByTimeAsync(1);
      await nextRelease;
      for (let second = 0; second < 44; second++) await rs.advanceTimersByTimeAsync(1000);
      await rs.advanceTimersByTimeAsync(998);
      helper.reply(running, { binding: peerBinding, dispatched: true, completedSteps: 1 });
      expect(await busy).toMatchObject({ binding: peerBinding, completedSteps: 1 });
      for (const [release, timer] of waiting) {
        clearTimeout(timer);
        helper.started(release);
        helper.reply(release, { binding, released: true });
      }
      expect(timeouts).toEqual([]);
      expect([...waiting.keys()].map(({ params }) => params)).toEqual([{ binding }]);
      expect(await run("observe", { session: expired })).toMatchObject({
        error: { code: "session_expired" },
      });
      const nextRead = helper.next("observe");
      const read = run("observe", { session: sibling });
      const frame = await nextRead;
      expect(frame.params).toMatchObject({ binding: siblingBinding });
      helper.reply(frame, { ...observation, binding: siblingBinding });
      expect(await read).toMatchObject({ ok: true, result: { session: sibling, tree } });
      expect(helper.received.filter(({ method }) => method === "unbind")).toHaveLength(1);
      const peerRead = helper.next("observe");
      const peerObservation = first.observe(peerBinding);
      helper.reply(await peerRead, { ...observation, binding: peerBinding });
      expect(await peerObservation).toMatchObject({ binding: peerBinding, tree });
    } finally {
      host.disconnect();
      rs.useRealTimers();
    }
  });

  it("bounds a started screenshot when capture waits outlast the queue reserve", async () => {
    const helper = mockHelper({ autoStart: false });
    const bridge = await helper.start();
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const next = helper.next("observe");
      const read = bridge.observe(binding, {
        screenshot: true,
        timeoutMs: 45_000,
        onTimeout: () => {},
      });
      const refused = expect(read).rejects.toMatchObject({ code: "request_timeout" });
      const frame = await next;
      const started = 41_900;
      expect(Number(frame.queueWaitMs)).toBeGreaterThan(started);
      await rs.advanceTimersByTimeAsync(started);
      helper.started(frame);
      await bridge.accessStatus();
      // Two capture operations can each take up to three seconds.
      const finish = Math.min(Number(frame.budgetMs ?? Infinity), started + 5_400);
      await rs.advanceTimersByTimeAsync(finish - started);
      if (!bridge.closed) {
        helper.write(
          encodeFrame({ v: 1, id: frame.id, ok: false, error: { code: "request_timeout" } }),
        );
      }
      await refused;
      expect(bridge.closed).toBe(false);
      expect(await bridge.accessStatus()).toEqual(access);
    } finally {
      rs.useRealTimers();
    }
  });

  it("returns the host deadline through DeviceConnector when an act waits behind another host", async () => {
    const helper = mockHelper({ autoStart: false, autoStatus: false });
    const first = await helper.start();
    const bridge = await helper.start({ includeAccess: true });
    const host = new ComputerUseHost({
      discover: async () => "/mock.app",
      launch: async () => bridge,
      setOptedIn: () => {},
    });
    const fetch = rs
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ gatewayUrl: "wss://gateway.example" }));
    const connector = new DeviceConnector({
      credential: { cloudUrl: "https://cloud.example", token: "test" },
      connect: (options) => {
        queueMicrotask(() => options.onStatus?.("online"));
        return {
          send: ({ to, id, payload }) => {
            const { action, args } = payload as ActionRequest;
            const slot = host.prepare(action, instance, args)!;
            void slot
              .run()
              .then(({ response }) => options.onMessage({ from: to, id, payload: response }))
              .finally(slot.release);
            return true;
          },
          sendFrame: () => false,
          stop: () => {},
        };
      },
    });
    try {
      const nextBind = helper.next("bind");
      const bind = connector.run("mac", "computer.bind", { window: 1 });
      helper.reply(await nextBind, {
        binding,
        window: {
          window: 1,
          appName: "Notes",
          bundleName: "Notes",
          bundleId: "com.apple.Notes",
          title: "Notes",
          bounds: [0, 0, 10, 10],
        },
      });
      const bound = await bind;
      if (!bound.ok) throw new Error(bound.error.code);
      const { session } = bound.result as { session: string };
      rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const nextFirst = helper.next("act");
      const busy = first.act(action, { timeoutMs: 45_000 });
      const running = await nextFirst;
      helper.started(running);
      const next = helper.next("act");
      const reply = rs.fn();
      void connector.run("mac", "computer.act", { session, steps: action.steps }).then(reply);
      const waiting = await next;
      await rs.advanceTimersByTimeAsync(40_000);
      helper.reply(running, { binding, dispatched: true, completedSteps: 1 });
      await busy;
      helper.started(waiting);
      const nextSnapshot = helper.next("access_status");
      const snapshot = bridge.accessStatus();
      helper.reply(await nextSnapshot, access);
      await snapshot;
      await rs.advanceTimersByTimeAsync(6_999);
      expect(reply).not.toHaveBeenCalled();
      await rs.advanceTimersByTimeAsync(1);
      expect(reply.mock.calls).toMatchObject([
        [
          {
            error: { kind: "interrupted", code: "request_timeout" },
          },
        ],
      ]);
    } finally {
      host.disconnect();
      connector.stop();
      fetch.mockRestore();
      rs.useRealTimers();
    }
  });

  it.each([
    true,
    false,
  ])("disconnects a silent helper and releases later calls (started: %s)", async (autoStart) => {
    const helper = mockHelper({ autoStatus: false, autoStart });
    let bridge: ComputerUseBridge;
    const launch = rs.fn(async (options: LaunchOptions) => {
      bridge = await helper.start({ includeAccess: options.includeAccess });
      return bridge;
    });
    const host = new ComputerUseHost({
      discover: async () => "/mock.app",
      isOptedIn: () => true,
      setOptedIn: () => {},
      launch,
    });
    async function run(method: string, params: JsonObject) {
      const slot = host.prepare(method, instance, params)!;
      try {
        return (await slot.run()).response;
      } finally {
        slot.release();
      }
    }
    try {
      const nextBind = helper.next("bind");
      const bound = run("computer.bind", { window: 1 });
      helper.reply(await nextBind, {
        binding,
        window: {
          window: 1,
          appName: "Notes",
          bundleName: "Notes",
          bundleId: "com.apple.Notes",
          title: "Notes",
          bounds: [0, 0, 10, 10],
        },
      });
      const session = ((await bound) as { result: { session: string } }).result.session;
      rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const nextAct = helper.next("act");
      const act = run("computer.act", { session, steps: action.steps });
      await nextAct;
      // A round trip drains the execution notice before the test advances the host's clock.
      const status = helper.next("access_status");
      const snapshot = bridge!.accessStatus();
      helper.reply(await status, access);
      await snapshot;
      const queued = run("computer.windows", {});
      await rs.advanceTimersByTimeAsync(3_000);
      const observe = run("computer.observe", { session });
      await rs.advanceTimersByTimeAsync(42_000);
      expect(await queued).toMatchObject({ error: { code: "request_timeout" } });
      expect(helper.received.some(({ method }) => method === "windows")).toBe(false);
      expect(helper.open).toBe(true);
      await rs.advanceTimersByTimeAsync(2_000);
      expect(await act).toMatchObject({
        error: {
          kind: "interrupted",
          code: "request_timeout",
          details: { code: "request_timeout" },
        },
      });
      expect(await observe).toMatchObject({ error: { kind: "stale", code: "session_expired" } });
      // Only this host's connection closes. The shared helper ends its sessions, not itself.
      await helper.closed();
      expect(await run("computer.observe", { session })).toMatchObject({
        error: { kind: "stale" },
      });
      expect(
        helper.received.filter(({ method }) => method === "act" || method === "observe"),
      ).toHaveLength(1);
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      rs.useRealTimers();
      host.disconnect();
    }
  });

  it.each([
    {
      ending: "sends its local stop notice during an act",
      kind: "interrupted",
      code: "session_stopped",
      method: "act",
      end: () => encodeFrame({ v: 1, id: null, ok: false, error: { code: "session_stopped" } }),
    },
    {
      ending: "exits partway through a screenshot reply",
      kind: "interrupted",
      code: "connection_closed",
      method: "observe",
      end: (id: unknown) => {
        const png = Buffer.alloc(33);
        Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(png);
        png.writeUInt32BE(1, 16);
        png.writeUInt32BE(1, 20);
        const screenshot = { mimeType: "image/png", width: 1, height: 1, bytes: png.length };
        const frame = encodeFrame(
          { v: 1, id, ok: true, result: { ...observation, screenshot } },
          png,
        );
        return frame.subarray(0, frame.length - 10);
      },
    },
    {
      ending: "sends a complete malformed frame",
      kind: "unavailable",
      code: "invalid_frame",
      method: "observe",
      end: () => {
        const json = Buffer.from("{not json}");
        const header = Buffer.alloc(8);
        header.writeUInt32BE(json.length, 0);
        return Buffer.concat([header, json]);
      },
    },
  ] as const)("answers $kind when the helper $ending, then stale", async ({
    kind,
    code,
    method,
    end,
  }) => {
    const helper = mockHelper();
    const host = new ComputerUseHost({
      discover: async () => "/mock.app",
      isOptedIn: () => true,
      setOptedIn: () => {},
      launch: (options) => helper.start({ includeAccess: options.includeAccess }),
    });
    cleanups.push(() => host.disconnect());
    async function run(operation: string, params: JsonObject, body?: Uint8Array) {
      const slot = host.prepare(operation, instance, params, body)!;
      try {
        return (await slot.run()).response;
      } finally {
        slot.release();
      }
    }
    const nextBind = helper.next("bind");
    const bound = run("computer.bind", { window: 1 });
    helper.reply(await nextBind, {
      binding,
      window: {
        window: 1,
        appName: "Notes",
        bundleName: "Notes",
        bundleId: "com.apple.Notes",
        title: "Notes",
        bounds: [0, 0, 10, 10],
      },
    });
    const session = ((await bound) as { result: { session: string } }).result.session;
    const next = helper.next(method);
    const running =
      method === "act"
        ? run("computer.act", { session, steps: action.steps })
        : run("computer.observe", { session, screenshot: true }, new Uint8Array());
    helper.end(end((await next).id));
    expect(await running).toMatchObject({ ok: false, error: { kind, code, details: { code } } });
    expect(await run("computer.observe", { session })).toMatchObject({ error: { kind: "stale" } });
  });

  it("aborts independently before or after writing without replaying the action", async () => {
    const helper = mockHelper();
    const bridge = await helper.start();
    await expect(bridge.act(action, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: "request_aborted",
    });
    const controller = new AbortController();
    const next = helper.next("act");
    const act = bridge.act(action, { signal: controller.signal });
    const rejected = expect(act).rejects.toMatchObject({
      code: "action_outcome_unknown",
      cause: expect.objectContaining({ code: "request_aborted" }),
    });
    const request = await next;
    controller.abort();
    await rejected;
    helper.reply(request, { binding, dispatched: true, completedSteps: 1 });
    expect(await bridge.accessStatus()).toEqual(access);
    expect(helper.received.filter(({ method }) => method === "act")).toHaveLength(1);
  });

  it("rejects every pending request on EOF and closes before notifying listeners", async () => {
    const helper = mockHelper();
    const bridge = await helper.start();
    const disconnected = new Promise<string>((resolve) =>
      bridge.onDisconnect((error) => {
        expect(bridge.closed).toBe(true);
        resolve(error.code);
      }),
    );
    const nextObserve = helper.next("observe");
    const nextAct = helper.next("act");
    const observe = expect(bridge.observe(binding)).rejects.toMatchObject({
      code: "connection_closed",
    });
    const act = expect(bridge.act(action)).rejects.toMatchObject({
      code: "action_outcome_unknown",
    });
    await Promise.all([nextObserve, nextAct]);
    helper.disconnect();
    await Promise.all([observe, act]);
    expect(await disconnected).toBe("connection_closed");
    expect(bridge.closed).toBe(true);
    await expect(bridge.windows()).rejects.toMatchObject({ code: "connection_closed" });
  });

  it("fails closed on a binary announcement for an access reply before reading its body", async () => {
    const helper = mockHelper({ autoStatus: false });
    const bridge = await helper.start();
    const next = helper.next("access_status");
    const status = expect(bridge.accessStatus()).rejects.toMatchObject({ code: "invalid_frame" });
    const request = await next;
    const json = Buffer.from(
      JSON.stringify({
        v: 1,
        id: request.id,
        ok: true,
        result: {
          ...access,
          screenshot: { mimeType: "image/png", width: 1, height: 1, bytes: 33 },
        },
      }),
    );
    const header = Buffer.alloc(8);
    header.writeUInt32BE(json.length, 0);
    header.writeUInt32BE(33, 4);
    helper.write(Buffer.concat([header, json]));
    await status;
    expect(bridge.closed).toBe(true);
    await helper.closed();
  });
});

const canBuildNative =
  process.platform === "darwin" &&
  process.arch === "arm64" &&
  spawnSync("/usr/bin/xcrun", ["--find", "swiftc"], { stdio: "ignore" }).status === 0;

describe.skipIf(!canBuildNative)("macOS helper integration", () => {
  let appPath: string;
  beforeAll(() => {
    appPath = join(mkdtempSync(join(tempRoot, "rcu-swift-")), APP_NAME);
    const script = fileURLToPath(new URL("../../scripts/computer-use.swift", import.meta.url));
    execFileSync("/usr/bin/swift", [script, "build", "--self-test-build", "--app", appPath], {
      timeout: 300_000,
    });
  }, 330_000);
  afterAll(() => {
    if (appPath) rmSync(dirname(appPath), { recursive: true, force: true });
  });

  it("starts the macOS helper with no prompt and runs window calls through the host", async () => {
    const stateDir = runDirectory();
    const socketPath = join(stateDir, "helper.sock");
    await expect(
      ComputerUseBridge.launch({
        appPath,
        socketPath,
        launcher: () => {
          throw new Error("unexpected launch");
        },
      }),
    ).rejects.toMatchObject({
      code: "invalid_helper_bundle",
    });

    let helperExit: Promise<unknown[]> | undefined;
    const launcher = rs.fn(() => {
      const child = spawn(
        "/bin/sh",
        [
          "-c",
          '"$@" & server=$!; wait "$server"',
          "rome-native-test",
          join(appPath, "Contents/MacOS/RomeComputerUse"),
          "--self-test-server",
          stateDir,
        ],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      helperExit = once(child, "exit");
      child.stderr?.on("data", (data) => process.stderr.write(data));
    });
    const launch = (options?: Partial<LaunchOptions>) =>
      ComputerUseBridge.launch({
        appPath,
        includeAccess: true,
        locale: "ja-JP",
        ...options,
        socketPath,
        verifyBundle: () => {},
        launcher,
      });

    const bridge = await launch();
    cleanups.push(() => bridge.close());
    expect(bridge.helperPid).toBeGreaterThan(0);
    expect(bridge.initialAccess).toEqual({ status: "authorized", revision: 1 });
    expect(await bridge.accessStatus()).toEqual(bridge.initialAccess);
    expect(await bridge.openPermissionGuide()).toEqual({ status: "authorized", revision: 1 });
    await expect(bridge.windows()).rejects.toMatchObject({
      code: "desktop_disabled",
      retryable: false,
    });
    // A second host joins the same helper process without starting another.
    const second = await launch();
    cleanups.push(() => second.close());
    expect(launcher).toHaveBeenCalledTimes(1);
    expect(second.helperPid).toBe(bridge.helperPid);
    expect(second.instanceId).toBe(bridge.instanceId);
    bridge.close();
    expect(await second.accessStatus()).toEqual(second.initialAccess);
    second.close();
    // With no host and no window left, the helper exits and removes its socket.
    expect(await helperExit).toEqual([0, null]);
    expect(existsSync(socketPath)).toBe(false);
    expect(existsSync(stateDir)).toBe(true);

    rs.stubEnv("HOME", dirname(appPath));
    cleanups.push(() => rs.unstubAllEnvs());
    const host = new ComputerUseHost({
      isOptedIn: () => true,
      setOptedIn: () => {},
      discover: async () => appPath,
      launch: (options) => launch(options),
    });
    cleanups.push(() => host.disconnect());
    const operation = host.prepare("computer.windows", instance, {})!;
    expect((await operation.run()).response).toMatchObject({
      ok: false,
      error: { code: "desktop_disabled" },
    });
    operation.release();
    expect(launcher).toHaveBeenCalledTimes(2);
    host.disconnect();
    expect(await helperExit).toEqual([0, null]);
  }, 30_000);

  it("publishes a higher build with the native helper and keeps it when offered an older build", async () => {
    const home = runDirectory();
    const upgrade = join(home, APP_NAME);
    const staged = stagedHelperPath(home);
    const plist = "Contents/Info.plist";
    const run = promisify(execFile);
    const stage = (templatePath: string) =>
      stageComputerUseHelper({
        homeDir: home,
        templatePath,
        log: console,
        async execFile(tool, args, options) {
          // The self-test bundle lacks a release signature. Registration affects the user's Launch Services database.
          if (tool === "/usr/bin/codesign")
            return { stdout: "", stderr: `CDHash=${"a".repeat(40)}` };
          if (tool.endsWith("/lsregister")) return { stdout: "", stderr: "" };
          return run(tool, args, options);
        },
      });
    const bundleBuild = async (bundle: string) => {
      const { stdout } = await run("/usr/bin/plutil", [
        "-extract",
        "CFBundleVersion",
        "raw",
        "-o",
        "-",
        join(bundle, plist),
      ]);
      return stdout.trim();
    };
    const originalBuild = await bundleBuild(appPath);
    const higherBuild = String(Number(originalBuild) + 1);
    await fs.cp(appPath, upgrade, { recursive: true });
    await run("/usr/bin/plutil", [
      "-replace",
      "CFBundleVersion",
      "-string",
      higherBuild,
      join(upgrade, plist),
    ]);
    rs.stubEnv("ROME_COMPUTER_USE_SELF_TEST_HOME", home);
    cleanups.push(() => rs.unstubAllEnvs());

    expect(await stage(appPath)).toBe(true);
    expect(await bundleBuild(staged)).toBe(originalBuild);
    let finished = false;
    const publishing = stage(upgrade).finally(() => {
      finished = true;
    });
    try {
      while (!finished) await fs.access(staged);
    } finally {
      expect(await publishing).toBe(true);
    }
    expect(await bundleBuild(staged)).toBe(higherBuild);

    expect(await stage(appPath)).toBe(true);
    expect(await bundleBuild(staged)).toBe(higherBuild);
  }, 30_000);
});
