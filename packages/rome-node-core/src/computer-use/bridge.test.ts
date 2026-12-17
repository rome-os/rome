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
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ComputerUseBridge } from "./bridge.js";
import { DeviceConnector } from "../connector.js";
import type { ActionRequest } from "../actions.js";
import { ComputerUseHost } from "./host.js";
import { encodeFrame, FrameDecoder } from "./frames.js";
import type { ComputerUseError, JsonObject, RequestParams } from "./protocol.js";

const instance = "A980C63A-8313-47D8-AC0F-9E26D01236E1";
const binding = "5B49A753-ABA1-476C-A4F0-CE6155BEF144";
const tree = '1 AXButton {"actions":["AXPress"]}';
const observation = {
  binding,
  window: {
    window: 1,
    appName: "Notes",
    bundleName: "Notes",
    bundleId: "com.apple.Notes",
    title: "",
    bounds: [0, 0, 12, 12],
  },
  windows: [{ window: 1, title: "" }],
  tree,
  truncated: false,
};
function bindParams(id: number) {
  return { bundleId: "com.apple.Notes", windows: [id] };
}
function initial(window: number, nativeBinding = binding) {
  return {
    binding: nativeBinding,
    bundleId: "com.apple.Notes",
    windows: [{ window, title: "Notes", tree, truncated: false }],
  };
}
const action = { binding, window: 1, steps: [{ type: "click" as const, element: 1 }] };
const access = { status: "authorized", revision: 1 } as const;
const tempRoot = process.platform === "darwin" ? "/private/tmp" : "/tmp";
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

type Projection = { apps: [{ session: string }] };
type HandshakeMode = "normal" | "v7" | "legacy" | "stall" | "drop";
type LaunchOptions = Parameters<typeof ComputerUseBridge.launch>[0];

/** A private run folder like the one the helper keeps for its socket. */
function runDirectory(): string {
  const directory = mkdtempSync(join(tempRoot, "rcu-run-"));
  chmodSync(directory, 0o700);
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function mockHelper(
  options: { handshake?: HandshakeMode; autoStatus?: boolean; autoStart?: boolean } = {},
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
            const params = request.params as RequestParams["hello"];
            reply(request, {
              ...(options.handshake === "legacy"
                ? {}
                : { sessionApi: options.handshake === "v7" ? 7 : 8 }),
              instance,
              helperPid: process.pid,
              locale: "en",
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
  }

  /** Stands in for starting the helper: one new connection per bridge. */
  const connect = rs.fn(async () => {
    if (!server) await listen();
    const socket = createConnection(socketPath);
    await once(socket, "connect");
    return socket;
  });
  cleanups.push(() => {
    client?.destroy();
    server?.close();
  });

  async function start(launchOptions: Partial<LaunchOptions> = {}) {
    const bridge = await ComputerUseBridge.launch({
      helperPath: "/mock/rome-computer-use",
      connect,
      ...launchOptions,
    });
    cleanups.push(() => bridge.close());
    return bridge;
  }

  return {
    start,
    listen,
    connect,
    received,
    reply,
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
    helperPath: "/mock/rome-computer-use",
    available: () => true,
    isOptedIn: () => true,
    launch: async () => bridge,
  });
  async function run(method: string, args: JsonObject) {
    const slot = host.prepare(
      method === "windows"
        ? "computer.getApps"
        : method === "get"
          ? "computer.refresh"
          : `computer.${method}`,
      instance,
      args,
    )!;
    try {
      return (await slot.run()).response;
    } finally {
      slot.release();
    }
  }
  async function bind(id: number, nativeBinding: string) {
    const nextBind = helper.next("bind");
    const bound = run("bind", bindParams(id));
    helper.reply(await nextBind, initial(id, nativeBinding));
    const response = await bound;
    if (!response.ok) throw new Error(response.error.code);
    return (response.result as Projection).apps[0].session;
  }
  return { helper, first, host, run, bind };
}

// The helper is a Mac app's, reached over a Unix socket; Windows has neither.
describe.skipIf(process.platform === "win32")("Computer Use Unix socket bridge", () => {
  it("joins the user's helper with no launch secret and closes idempotently", async () => {
    const helper = mockHelper();
    const bridge = await helper.start();
    expect(helper.connect).toHaveBeenCalledTimes(1);
    expect(helper.received[0]).toMatchObject({
      method: "hello",
      params: { sessionApi: 8, promptCode: true, coverCode: true, capturePromptCode: true },
    });
    expect(helper.received[0].params).not.toHaveProperty("nonce");
    expect(helper.received[0].params).not.toHaveProperty("proof");
    expect(bridge.instanceId).toBe(instance);
    expect(bridge.helperPid).toBe(process.pid);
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
  });

  it("times out a stalled hello", async () => {
    const helper = mockHelper({ handshake: "stall" });
    await expect(helper.start({ handshakeTimeoutMs: 150 })).rejects.toMatchObject({
      code: "request_timeout",
    });
    expect(helper.received).toHaveLength(1);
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

  it.each([
    "legacy",
    "v7",
  ] as const)("refuses a %s helper before using a window", async (handshake) => {
    const helper = mockHelper({ handshake });
    await expect(helper.start()).rejects.toMatchObject({ code: "unsupported_version" });
    expect(helper.received.map(({ method }) => method)).toEqual(["hello"]);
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

  it.each([
    "bind",
    "get",
    "act",
  ] as const)("rejects the %s reply when it names another window", async (method) => {
    const helper = mockHelper();
    const bridge = await helper.start();
    const next = helper.next(method);
    const read =
      method === "bind"
        ? bridge.bind(bindParams(2))
        : method === "get"
          ? bridge.get(binding, { window: 2 })
          : bridge.act({ ...action, window: 2 });
    const invalid = { code: "invalid_frame" };
    const failed = expect(read).rejects.toMatchObject(
      method === "act" ? { code: "action_outcome_unknown", cause: invalid } : invalid,
    );
    helper.reply(
      await next,
      method === "act"
        ? { ...observation, dispatched: true, completedSteps: 1, settled: true }
        : method === "bind"
          ? initial(1)
          : observation,
    );
    await failed;
  });

  it("accepts a failed selected tree and rejects missing or unsolicited tree results", async () => {
    const failure = { window: 2, title: "B", readError: "budget_exhausted" };
    const first = initial(1);
    const result = { ...first, windows: [...first.windows, failure] };
    for (const windows of [[1, 2], [1], [2]]) {
      const helper = mockHelper();
      const bridge = await helper.start();
      const next = helper.next("bind");
      const binding = bridge.bind({ ...bindParams(1), windows });
      helper.reply(await next, result);
      if (windows.length === 2) await expect(binding).resolves.toEqual(result);
      else await expect(binding).rejects.toMatchObject({ code: "invalid_frame" });
    }
    const helper = mockHelper();
    const bridge = await helper.start();
    const next = helper.next("bind");
    const binding = bridge.bind(bindParams(1));
    helper.reply(await next, { ...first, windows: [{ window: 1, title: "A" }] });
    await expect(binding).rejects.toMatchObject({ code: "invalid_frame" });
  });

  it("allows missing windows on refresh but rejects mismatched selections and bindings", async () => {
    const listed = { window: 2, title: "B" };
    for (const reply of [
      { binding, windows: [] },
      { binding, windows: [listed] },
      { binding, windows: [...initial(1).windows, listed] },
      { binding, windows: [listed, listed] },
      { binding: "BD23D45F-177B-40E8-B9EA-23FD4931A9A2", windows: initial(2).windows },
    ]) {
      const helper = mockHelper();
      const bridge = await helper.start();
      const next = helper.next("readWindows");
      const read = bridge.readWindows({ binding, windows: [2], requireAll: true });
      helper.reply(await next, reply);
      await expect(read).rejects.toMatchObject({ code: "invalid_frame" });
    }
    const helper = mockHelper();
    const bridge = await helper.start();
    const next = helper.next("readWindows");
    const read = bridge.readWindows({ binding, windows: [2], requireAll: false });
    helper.reply(await next, { binding, windows: [] });
    await expect(read).resolves.toEqual({ binding, windows: [] });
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
    const bind = bridge.bind(bindParams(12));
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
    helper.reply(bindRequest, initial(12));
    expect(await bind).toEqual(initial(12));
    helper.reply(windowsRequest, { windows: [window] });
    expect(await windows).toEqual({ windows: [window] });

    const nextObserve = helper.next("get");
    const observe = bridge.get(binding, { window: 1, element: 1, screenshot: true });
    const observeRequest = await nextObserve;
    expect(observeRequest.params).toEqual({ binding, window: 1, element: 1, screenshot: true });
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
    const failure = expect(bridge.act({ ...action })).rejects.toMatchObject({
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
    helper.reply(actRequest, {
      ...observation,
      settled: true,
      binding,
      dispatched: true,
      completedSteps: 1,
    });

    const nextObserve = helper.next("get");
    const observe = bridge.get(binding, { window: 1, timeoutMs: 150 });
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
      "get",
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
      helper.reply(frame, {
        ...observation,
        settled: true,
        binding,
        dispatched: true,
        completedSteps: 1,
      });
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
      helper.reply(running, {
        ...observation,
        settled: true,
        binding,
        dispatched: true,
        completedSteps: 1,
      });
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
      helper.reply(running, {
        ...observation,
        settled: true,
        binding,
        dispatched: true,
        completedSteps: 1,
      });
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
    "get",
    "bind",
    "unbind",
    "windows",
  ])("refuses a late %s behind another host's act and keeps its session", async (method) => {
    const { helper, first, host, run, bind } = await hostsOnSharedWorker();
    try {
      const peerBinding = "1D1BF5FC-A1B7-4C90-B807-0E378F7F3471";
      const nextPeerBind = helper.next("bind");
      const peer = first.bind(bindParams(4));
      helper.reply(await nextPeerBind, initial(4, peerBinding));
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
        method === "bind"
          ? bindParams(2)
          : method === "windows"
            ? {}
            : method === "get"
              ? { session, windowId: 1 }
              : { session },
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
      helper.reply(running, {
        ...observation,
        settled: true,
        binding: peerBinding,
        dispatched: true,
        completedSteps: 1,
      });
      await busy;
      if (queueWait > workerFree) {
        helper.started(frame);
        await rs.advanceTimersByTimeAsync(3_200);
        const results: Record<string, JsonObject> = {
          get: observation,
          bind: initial(2),
          unbind: { binding, released: true },
          windows: { windows: [] },
        };
        helper.reply(frame, results[method]!);
      }
      expect(await queued).toMatchObject({ error: { kind: "unavailable", code: "queue_timeout" } });
      const nextRead = helper.next("get");
      const read = run("get", { windowId: 1, session: witness });
      helper.reply(await nextRead, { ...observation, binding: witnessBinding });
      expect(await read).toMatchObject({
        ok: true,
        result: {
          apps: [{ session: witness, windows: [{ axTree: { type: "full", lines: [tree] } }] }],
        },
      });
    } finally {
      host.disconnect();
      rs.useRealTimers();
    }
  });

  it("releases an idle window when another host finishes a 45-second act", async () => {
    const { helper, first, host, run, bind } = await hostsOnSharedWorker();
    const siblingBinding = "CC208264-56F9-4DB5-ADA6-C767DD4D8DF5";
    const peerBinding = "1D1BF5FC-A1B7-4C90-B807-0E378F7F3471";
    rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const nextPeerBind = helper.next("bind");
      const peer = first.bind(bindParams(3));
      helper.reply(await nextPeerBind, initial(3, peerBinding));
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
      helper.reply(running, {
        ...observation,
        settled: true,
        binding: peerBinding,
        dispatched: true,
        completedSteps: 1,
      });
      expect(await busy).toMatchObject({ binding: peerBinding, completedSteps: 1 });
      for (const [release, timer] of waiting) {
        clearTimeout(timer);
        helper.started(release);
        helper.reply(release, { binding, released: true });
      }
      expect(timeouts).toEqual([]);
      expect([...waiting.keys()].map(({ params }) => params)).toEqual([{ binding }]);
      expect(await run("get", { windowId: 1, session: expired })).toMatchObject({
        error: { code: "session_expired" },
      });
      const nextRead = helper.next("get");
      const read = run("get", { windowId: 1, session: sibling });
      const frame = await nextRead;
      expect(frame.params).toMatchObject({ binding: siblingBinding });
      helper.reply(frame, { ...observation, binding: siblingBinding });
      expect(await read).toMatchObject({
        ok: true,
        result: {
          apps: [{ session: sibling, windows: [{ axTree: { type: "full", lines: [tree] } }] }],
        },
      });
      expect(helper.received.filter(({ method }) => method === "unbind")).toHaveLength(1);
      const peerRead = helper.next("get");
      const peerObservation = first.get(peerBinding, { window: 1 });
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
      const next = helper.next("get");
      const read = bridge.get(binding, {
        window: 1,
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
      helperPath: "/mock/rome-computer-use",
      available: () => true,
      isOptedIn: () => true,
      launch: async () => bridge,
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
      const bind = connector.run("mac", "computer.bind", bindParams(1));
      helper.reply(await nextBind, initial(1));
      const bound = await bind;
      if (!bound.ok) throw new Error(bound.error.code);
      const {
        apps: [{ session }],
      } = bound.result as Projection;
      rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const nextFirst = helper.next("act");
      const busy = first.act(action, { timeoutMs: 45_000 });
      const running = await nextFirst;
      helper.started(running);
      const next = helper.next("act");
      const reply = rs.fn();
      void connector
        .run("mac", "computer.act", { session, windowId: 1, steps: action.steps })
        .then(reply);
      const waiting = await next;
      await rs.advanceTimersByTimeAsync(40_000);
      helper.reply(running, {
        ...observation,
        settled: true,
        binding,
        dispatched: true,
        completedSteps: 1,
      });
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
      helperPath: "/mock/rome-computer-use",
      available: () => true,
      isOptedIn: () => true,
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
      const bound = run("computer.bind", bindParams(1));
      helper.reply(await nextBind, initial(1));
      const session = ((await bound) as { result: Projection }).result.apps[0].session;
      rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const nextAct = helper.next("act");
      const act = run("computer.act", { session, windowId: 1, steps: action.steps });
      await nextAct;
      // A round trip drains the execution notice before the test advances the host's clock.
      const status = helper.next("access_status");
      const snapshot = bridge!.accessStatus();
      helper.reply(await status, access);
      await snapshot;
      const queued = run("computer.getApps", {});
      await rs.advanceTimersByTimeAsync(3_000);
      const observe = run("computer.refresh", { windowId: 1, session });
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
      expect(await run("computer.refresh", { windowId: 1, session })).toMatchObject({
        error: { kind: "stale" },
      });
      expect(
        helper.received.filter(({ method }) => method === "act" || method === "get"),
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
      method: "get",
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
      method: "get",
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
      helperPath: "/mock/rome-computer-use",
      available: () => true,
      isOptedIn: () => true,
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
    const bound = run("computer.bind", bindParams(1));
    helper.reply(await nextBind, initial(1));
    const session = ((await bound) as { result: Projection }).result.apps[0].session;
    const next = helper.next(method);
    const running =
      method === "act"
        ? run("computer.act", { session, windowId: 1, steps: action.steps })
        : run("computer.refresh", { windowId: 1, session, screenshot: true }, new Uint8Array());
    helper.end(end((await next).id));
    expect(await running).toMatchObject({ ok: false, error: { kind, code, details: { code } } });
    expect(await run("computer.refresh", { windowId: 1, session })).toMatchObject({
      error: { kind: "stale" },
    });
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
    helper.reply(request, {
      ...observation,
      settled: true,
      binding,
      dispatched: true,
      completedSteps: 1,
    });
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
    const nextObserve = helper.next("get");
    const nextAct = helper.next("act");
    const observe = expect(bridge.get(binding, { window: 1 })).rejects.toMatchObject({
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
