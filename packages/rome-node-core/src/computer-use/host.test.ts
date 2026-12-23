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
import { abilitiesOf } from "../computer-abilities.js";
import { COMPUTER_USE_GUIDE } from "./guide.js";
import { ComputerUseHost } from "./host.js";
import * as launch from "./launch.js" with { rstest: "importActual" };
import { createHelperPermissionCache } from "./launch.js";
import { ComputerUseError, PNG_LIMIT, type RequestParams, type Results } from "./protocol.js";

const mock = rs.hoisted(() => ({
  launch: rs.fn(),
  available: rs.fn(),
  optedIn: true,
}));
rs.mock("./bridge.js", () => ({ ComputerUseBridge: { launch: mock.launch } }));
// The helper runs only on macOS 14 or later. These tests stand in for that Mac.
rs.mock("./launch.js", () => ({
  ...launch,
  helperAvailable: (path: string | undefined) => mock.available(path),
}));

const HELPER = "/Applications/Rome.app/Contents/MacOS/rome-computer-use";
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
type Projection = { apps: [{ session: string }] };
const state: Results["get"] = {
  binding: nativeId,
  window: { ...window, bounds: [...window.bounds] },
  windows: [{ window: 1, title }],
  tree,
  truncated: false,
};
function app(id: number) {
  return { bundleId: id === 1 ? window.bundleId : "app.example." + id };
}
function boundApp(
  { bundleId, windows }: RequestParams["bind"],
  binding: string = nativeId,
): Results["bind"] {
  const id = bundleId === window.bundleId ? 1 : Number(bundleId.split(".").at(-1));
  return {
    binding,
    bundleId,
    windows: [
      {
        window: id,
        title,
        ...(windows && !windows.includes(id) ? {} : { tree, truncated: false }),
      },
    ],
  };
}
const cleanups: (() => unknown)[] = [];

beforeEach(() => {
  mock.available.mockReset();
  mock.available.mockImplementation((path?: string) => Boolean(path));
  mock.optedIn = true;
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
    recheckAccess: rs.fn(
      async (): Promise<Results["recheck_access"]> => ({
        status: "authorized",
        revision: 1,
      }),
    ),
    windows: rs.fn(
      async (): Promise<Results["windows"]> => ({
        windows: [{ ...window, bounds: [...window.bounds] }],
      }),
    ),
    bind: rs.fn(async (params: RequestParams["bind"]) => boundApp(params)),
    readWindows: rs.fn(
      async ({
        binding,
        windows,
      }: RequestParams["readWindows"]): Promise<Results["readWindows"]> => ({
        binding,
        windows: [1, 2].map((window) => ({
          window,
          title,
          ...(windows.includes(window) ? { tree, truncated: false } : {}),
        })),
      }),
    ),
    unbind: rs.fn(async (): Promise<Results["unbind"]> => ({ binding: nativeId, released: true })),
    get: rs.fn(async (_id: string, options: { window: number; screenshot?: boolean }) => ({
      ...state,
      binding: nativeId,
      window: { ...state.window, window: options.window },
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
        ...state,
        binding: nativeId,
        settled: true,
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
  computerUseHelperPath: string | undefined = HELPER,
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
    { isOptedIn: () => mock.optedIn, ...helperOptions },
  );
  cleanups.push(exec.disconnect);
  const json = async (action: string, args: unknown = {}, from = peer) => {
    const id = randomUUID();
    await exec.receive({ id, from, payload: { type: "request", action, args } });
    return replies.get(id)?.payload as
      | {
          result: Projection;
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
    expect(await json("computer.getApps", {}, from)).toMatchObject({ ok: true });
  };
  const bind = async (from = peer, windowId = 1) =>
    (await json("computer.bind", app(windowId), from))!.result.apps[0].session;
  return { exec, json, binary, bind, start };
}

function makeHost(deps: ConstructorParameters<typeof ComputerUseHost>[0] = {}) {
  return new ComputerUseHost({ helperPath: HELPER, isOptedIn: () => mock.optedIn, ...deps });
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
  return { session, windowId: 1, steps: [{ type: "type_text", text }] };
}

it("keeps app binds exclusive across windows without naming or renewing the held session", async () => {
  rs.useFakeTimers();
  const host = makeHost({ idleMs: 1000 });
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const bind = (window: number) => runHost(host, "computer.bind", app(window));
  try {
    const first = await bind(1);
    if (!first.ok) throw new Error(first.error.code);
    const {
      apps: [{ session }],
    } = first.result as Projection;
    await rs.advanceTimersByTimeAsync(600);
    helper.bind.mockRejectedValueOnce(new ComputerUseError("app_in_use"));
    const duplicate = await bind(2);
    expect(duplicate).toMatchObject(error("app_in_use"));
    expect(JSON.stringify(duplicate)).not.toContain(session);
    helper.bind.mockResolvedValueOnce(boundApp(app(3), randomUUID()));
    expect(await bind(3)).toMatchObject({ ok: true });
    await rs.advanceTimersByTimeAsync(401);
    expect(helper.unbind).toHaveBeenCalledWith(nativeId, expect.anything());
    expect(await runHost(host, "computer.refresh", { session, windowId: 1 })).toMatchObject(
      error("session_expired"),
    );
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("groups discovery by app instance without exposing native ownership or reading trees", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const first = {
    ...state.window,
    instanceId: "100-1",
    binding: nativeId,
    ownership: "mine" as const,
  };
  helper.windows.mockResolvedValueOnce({
    windows: [first, { ...first, window: 2, instanceId: "101-1" }, { ...first, window: 3 }],
  });
  expect((await f.json("computer.getApps"))?.result).toEqual([
    {
      ...app(1),
      appName: "App",
      instanceId: "100-1",
      windows: [
        { windowId: 1, title },
        { windowId: 3, title },
      ],
    },
    { ...app(1), appName: "App", instanceId: "101-1", windows: [{ windowId: 2, title }] },
  ]);
  expect(helper.bind).not.toHaveBeenCalled();
});

it.each([
  { windows: undefined },
  { windows: [2] },
  { windows: [] },
])("keeps all windows in a bind and selects trees with $windows", async ({ windows }) => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const a = { window: 1, title: "A" },
    b = { window: 2, title: "B" };
  const params = { ...app(1), instanceId: "100-1", ...(windows && { windows }) };
  helper.bind.mockResolvedValueOnce({
    ...params,
    binding: nativeId,
    windows: [a, b].map((w) => ({
      ...w,
      ...(!windows || windows.includes(w.window)
        ? { tree: tree + "\n  2 AXButton {}", truncated: false }
        : {}),
    })),
  });
  const reply = await f.json("computer.bind", params);
  expect(reply).toMatchObject({ ok: true });
  const result = reply!.result;
  expect(helper.bind).toHaveBeenLastCalledWith(params, expect.anything());
  const observed = (id: number) => windows?.includes(id) ?? true;
  expect(result).toEqual({
    apps: [
      {
        session: expect.any(String),
        ...app(1),
        instanceId: "100-1",
        windows: [a, b].map((w) => ({
          windowId: w.window,
          title: w.title,
          observed: observed(w.window),
          ...(observed(w.window)
            ? { axTree: { type: "full", lines: [tree, "  2 AXButton {}"] }, truncated: false }
            : {}),
        })),
      },
    ],
  });
  const session = result.apps[0].session;
  helper.get.mockResolvedValueOnce({ ...state, binding: nativeId, windows: [a, b] });
  const read = await f.json("computer.refresh", { session, windowId: 1 });
  expect(read?.result).toEqual({
    windowId: 1,
    apps: [
      {
        session,
        ...app(1),
        instanceId: "100-1",
        windows: [
          {
            windowId: 1,
            title,
            observed: observed(1),
            axTree: { type: "full", lines: [tree] },
            truncated: false,
          },
          { windowId: 2, title: "B", observed: observed(2) },
        ],
      },
    ],
  });
  expect(await f.json("computer.unbind", { session })).toMatchObject({
    result: { apps: [], released: true },
  });
});

it("keeps failed and deferred initial reads selected without inventing a tree", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  helper.bind.mockResolvedValueOnce({
    ...app(1),
    binding: nativeId,
    windows: [
      { window: 1, title, readError: "window_unavailable" },
      { window: 2, title: "B", readError: "budget_exhausted" },
      { window: 3, title: "C", tree, truncated: true },
    ],
  });
  const result = (await f.json("computer.bind", app(1)))!.result;
  expect(result.apps[0]).toEqual({
    ...app(1),
    session: expect.any(String),
    windows: [
      { windowId: 1, title, observed: true, readError: "window_unavailable" },
      { windowId: 2, title: "B", observed: true, readError: "budget_exhausted" },
      {
        windowId: 3,
        title: "C",
        observed: true,
        axTree: { type: "full", lines: [tree] },
        truncated: true,
      },
    ],
  });
  expect(
    await f.json("computer.refresh", { session: result.apps[0].session, windowId: 1 }),
  ).toMatchObject({
    result: { apps: [{ windows: [{ observed: true, axTree: { type: "full", lines: [tree] } }] }] },
  });
});

it("reports a new window without selecting it or reading it during the action", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  const b = { window: 2, title: "B", focused: true as const };
  helper.act.mockResolvedValueOnce({
    ...state,
    windows: [...state.windows, b],
    dispatched: true,
    completedSteps: 1,
    settled: true,
  });
  const act = await f.json("computer.act", { session, windowId: 1, action: "click", element: 3 });
  expect(act?.result).toEqual({
    windowId: 1,
    dispatched: true,
    completedSteps: 1,
    settled: true,
    apps: [
      {
        session,
        ...app(1),
        windows: [
          {
            windowId: 1,
            title,
            observed: true,
            axTree: { type: "full", lines: [tree] },
            truncated: false,
          },
          { windowId: 2, title: "B", focused: true, observed: false },
        ],
      },
    ],
  });
  expect(helper.act).toHaveBeenCalledWith(
    { binding: nativeId, window: 1, steps: [{ type: "click", element: 3 }] },
    expect.anything(),
  );
  expect(helper.get).not.toHaveBeenCalled();
  expect(await f.json("computer.refresh", { session, windowId: 2 })).toMatchObject({
    result: {
      apps: [
        {
          session,
          windows: [
            { windowId: 2, observed: false, axTree: { type: "full" } },
            { windowId: 1, observed: true },
          ],
        },
      ],
    },
  });
  expect(helper.get).toHaveBeenCalledWith(nativeId, expect.objectContaining({ window: 2 }));
  expect(helper.windows).not.toHaveBeenCalled();
  expect(helper.bind).toHaveBeenCalledTimes(1);
});

it("never infers a session from a shared peer, even for a window in discovery", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const a = await f.bind();
  const b = await f.bind(peer, 2);
  helper.windows.mockResolvedValueOnce({
    windows: [{ ...state.window, binding: nativeId, ownership: "mine" }],
  });
  await f.start();
  for (const [action, args] of [
    ["computer.refresh", { windowId: 1 }],
    ["computer.act", { windowId: 1, action: "click", element: 3 }],
    ["computer.unbind", {}],
    ["computer.act", { session: a, steps: [{ type: "click", element: 1 }] }],
  ] as const) {
    const denied = await f.json(action, args);
    expect(denied).toMatchObject(error("invalid_request"));
    expect(JSON.stringify(denied)).not.toContain(a);
  }
  expect(helper.get).not.toHaveBeenCalled();
  expect(helper.act).not.toHaveBeenCalled();
  expect(helper.unbind).not.toHaveBeenCalled();
  helper.get.mockRejectedValueOnce(new ComputerUseError("window_unavailable"));
  expect(await f.json("computer.refresh", { session: b, windowId: 1 })).toMatchObject(
    error("window_unavailable"),
  );
  const reply = await f.json("computer.refresh", { session: b, windowId: 7 });
  expect(reply).toMatchObject({ result: { apps: [{ session: b }], windowId: 7 } });
  expect(JSON.stringify(reply)).not.toContain(a);
  expect(helper.bind).toHaveBeenCalledTimes(2);
});

it("reclaims a full host slot after app exit without exposing native binding IDs", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const bindings = Array.from({ length: 9 }, () => randomUUID());
  let index = 0;
  helper.bind.mockImplementation(async (params) => boundApp(params, bindings[index++]));
  helper.windows.mockImplementation(async () => ({ windows: [], appBindings: bindings.slice(1) }));
  const open = (window: number) => f.json("computer.bind", app(window));
  const first = await open(1);
  for (let i = 2; i <= 9; i++) expect(await open(i)).toMatchObject({ ok: true });
  expect(await f.json("computer.getApps")).toMatchObject({ result: [] });
  expect(
    await f.json("computer.refresh", { session: first!.result.apps[0].session, windowId: 1 }),
  ).toMatchObject(error("session_expired"));
});

it("ends an app session on process exit or helper shutdown and rejects obsolete scope selectors", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  expect(await f.json("computer.bind", { window: 1, scope: "app" })).toMatchObject(
    error("invalid_request"),
  );
  expect(helper.bind).not.toHaveBeenCalled();
  const open = async (window: number) =>
    (await f.json("computer.bind", app(window)))!.result.apps[0].session;
  const session = await open(2);
  expect(await f.json("computer.act", { ...input(session), observe: true })).toMatchObject(
    error("invalid_request"),
  );
  expect(helper.act).not.toHaveBeenCalled();
  helper.get.mockRejectedValueOnce(new ComputerUseError("binding_unavailable"));
  const read = () => f.json("computer.refresh", { session, windowId: 2 });
  expect(await read()).toMatchObject(error("session_expired"));
  const nextHelper = fakeHelper();
  mock.launch.mockResolvedValue(nextHelper);
  const fresh = await open(2);
  expect(fresh).not.toBe(session);
  expect(await read()).toMatchObject(error("session_expired"));
  nextHelper.close();
  expect(await f.json("computer.refresh", { session: fresh, windowId: 2 })).toMatchObject(
    error("session_expired"),
  );
});

it("starts the helper on the first window call once the person set Computer Use up", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  expect(await f.json("computer.getApps")).toMatchObject({
    ok: true,
    result: [{ bundleId: window.bundleId, windows: [{ windowId: 1 }] }],
  });
  expect(mock.launch).toHaveBeenCalledTimes(1);
  const [options] = mock.launch.mock.calls[0];
  expect(options).toMatchObject({ helperPath: HELPER, includeAccess: true });
  expect(Object.keys(options).sort()).toEqual(
    ["helperPath", "includeAccess", "locale", "startupTimeoutMs"].sort(),
  );
  const session = await f.bind();
  expect(await f.json("computer.refresh", { windowId: 1, session })).toMatchObject({
    ok: true,
    result: { apps: [{ session, windows: [{ axTree: { type: "full", lines: [tree] } }] }] },
  });
  expect(await f.json("computer.act", input(session))).toMatchObject({
    result: { apps: [{ session }], dispatched: true },
  });
  expect(await f.json("computer.unbind", { session })).toMatchObject({
    result: { apps: [], released: true },
  });
  for (const [action, args] of [
    ["computer.refresh", { windowId: 1, session }],
    ["computer.act", input(session)],
    ["computer.unbind", { session }],
  ] as const)
    expect(await f.json(action, args)).toMatchObject({
      ok: false,
      error: { code: "session_expired", message: expect.stringContaining("computer.bind") },
    });
  expect(mock.launch).toHaveBeenCalledTimes(1);
});

it("refuses a window call before the person set Computer Use up, and never starts the helper", async () => {
  mock.optedIn = false;
  const f = executor();
  expect(await f.json("computer.getApps")).toMatchObject({
    ok: false,
    error: {
      code: "needs_system_permission",
      message: expect.stringContaining("Grant access next to Let Rome use this Mac"),
    },
  });
  expect(mock.launch).not.toHaveBeenCalled();
});

it("has no window actions on a host without the helper, such as rome-node", async () => {
  const f = executor(noAudit, "");
  expect(await f.json("computer.getApps")).toMatchObject(error("unsupported_action"));
  expect(mock.launch).not.toHaveBeenCalled();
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

it("refuses a second bind of the same window without returning the session", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  helper.bind.mockRejectedValueOnce(new ComputerUseError("app_in_use"));
  const refused = await f.json("computer.bind", app(1), peer);
  expect(refused).toMatchObject(error("app_in_use"));
  expect(JSON.stringify(refused)).not.toContain(session);
  expect(helper.bind).toHaveBeenCalledTimes(2);
});

it("limits the host to eight sessions without reissuing IDs at the limit", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const bind = (window: number, from = peer) => f.json("computer.bind", app(window), from);
  const first = await bind(1);
  expect(first).toMatchObject({ ok: true });
  for (let window = 2; window <= 8; window++)
    expect(await bind(window)).toMatchObject({ ok: true });
  expect(await bind(9)).toMatchObject(error("too_many_sessions"));
  helper.windows.mockResolvedValueOnce({
    windows: [{ ...state.window, ownership: "mine", binding: nativeId }],
  });
  expect(await bind(1, other)).toMatchObject(error("app_in_use"));
  expect(await bind(9, other)).toMatchObject(error("too_many_sessions"));
});

it("gives a host with no sessions the shared helper's device-full refusal", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  helper.bind.mockRejectedValueOnce(new ComputerUseError("busy"));
  const refused = await f.json("computer.bind", app(1));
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
  expect(await f.json("computer.bind", app(2), other)).toMatchObject({
    ok: false,
    error: {
      kind: "unavailable",
      code: "device_sessions_full",
      details: { code: "device_sessions_full" },
      message: expect.stringMatching(/release.*session.*no longer need.*try again/i),
    },
  });
});

it("counts an expired session against the host limit until the helper releases it", async () => {
  rs.useFakeTimers();
  const host = makeHost({ idleMs: 1000 });
  const bind = (window: number) => runHost(host, "computer.bind", app(window));
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    expect(await bind(1)).toMatchObject({ ok: true });
    await rs.advanceTimersByTimeAsync(500);
    const active = [];
    for (let window = 2; window <= 8; window++) {
      const bound = await bind(window);
      if (!bound.ok) throw new Error(bound.error.code);
      active.push({ windowId: window, session: (bound.result as Projection).apps[0].session });
    }
    const releaseFailure = new ComputerUseError("internal_error");
    helper.unbind.mockRejectedValueOnce(releaseFailure).mockRejectedValueOnce(releaseFailure);
    await rs.advanceTimersByTimeAsync(500);
    expect(helper.unbind).toHaveBeenCalledTimes(2);
    expect(await bind(9)).toMatchObject(error("too_many_sessions"));
    await rs.advanceTimersByTimeAsync(250);
    for (const target of active)
      expect(await runHost(host, "computer.refresh", target)).toMatchObject({ ok: true });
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
    (await f.json("computer.bind", app(window), from))!;
  const a = (await bind(1)).result.apps[0].session;
  const b = (await bind(2)).result.apps[0].session;
  expect(b).not.toBe(a);
  helper.bind.mockRejectedValueOnce(new ComputerUseError("app_in_use"));
  expect(await bind(1, other)).toMatchObject(error("app_in_use"));
  helper.windows.mockImplementation(async () => ({
    windows: [
      { ...window, bounds: [...window.bounds], ownership: "mine" as const, binding: nativeId },
    ],
  }));
  const listed = (await f.json("computer.getApps", {}, other))!;
  expect(listed).toMatchObject({
    ok: true,
    result: [{ bundleId: window.bundleId, windows: [{ windowId: 1 }] }],
  });
  const [listedWindow] = (listed.result as unknown as { windows: Record<string, unknown>[] }[])[0]
    .windows;
  for (const field of ["ownership", "binding", "session"])
    expect(listedWindow).not.toHaveProperty(field);
  expect(await f.json("computer.refresh", { windowId: 1, session: a }, other)).toMatchObject({
    ok: true,
  });
  expect(await f.json("computer.act", input(a), other)).toMatchObject({ ok: true });
  expect(await f.json("computer.unbind", { session: a }, other)).toMatchObject({ ok: true });
  expect(await f.json("computer.refresh", { windowId: 1, session: a })).toMatchObject(
    error("session_expired"),
  );
  expect(await f.json("computer.refresh", { windowId: 1, session: b })).toMatchObject({ ok: true });
});

it("answers status without starting the shared helper", async () => {
  const probePermissions = rs.fn(async () => true);
  const host = makeHost({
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
  helper.get.mockRejectedValueOnce(new ComputerUseError("binding_unavailable"));
  expect(await f.json("computer.refresh", { windowId: 1, session })).toMatchObject(
    error("session_expired"),
  );
  expect(helper.closed).toBe(true);
  expect(await f.json("computer.refresh", { windowId: 1, session })).toMatchObject(
    error("session_expired"),
  );
});

it.each([
  {
    steps: [{ type: "perform", element: 17, action: "AXPress" }],
    progress: { failedPhase: "refresh" },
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
  expect(await f.json("computer.act", { session, windowId: 1, steps })).toMatchObject({
    error: {
      code: "window_unavailable",
      kind: "stale",
      details: { completedSteps: 1, ...progress },
    },
  });
  expect(await f.json("computer.refresh", { windowId: 1, session })).toMatchObject({
    result: { apps: [{ session, windows: [{ axTree: { type: "full", lines: [tree] } }] }] },
  });
  expect(helper.get.mock.calls[0][0]).toBe(nativeId);
  expect(helper.act).toHaveBeenCalledTimes(1);
  expect(helper.bind).toHaveBeenCalledTimes(1);
  expect(helper.unbind).not.toHaveBeenCalled();
});

it("tracks changes across calls and recovers without a caller-supplied revision", async () => {
  const helper = fakeHelper();
  const complete = ["window", tree, "menuBar", "popups"].join("\n");
  const sample = { ...(await helper.get(nativeId, { window: 1 })), tree: complete };
  helper.bind.mockResolvedValueOnce({
    ...boundApp(app(1)),
    windows: [{ window: 1, title, tree: complete, truncated: false }],
  });
  helper.get.mockResolvedValue(sample);
  helper.readWindows.mockResolvedValue({
    binding: nativeId,
    windows: [{ window: 1, title, tree: complete, truncated: false }],
  });
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  const target = { session, windowId: 1 };
  const refresh = (args: object = target) => f.json("computer.refresh", args);
  const result = (type: string, revision: number) => ({
    result: { apps: [{ windows: [{ axTree: { type, revision } }] }] },
  });
  expect(await refresh()).toMatchObject(result("unchanged", 1));
  helper.act.mockResolvedValueOnce({
    ...sample,
    settled: true,
    dispatched: true,
    completedSteps: 1,
  });
  expect(await f.json("computer.act", input(session))).toMatchObject(result("unchanged", 1));
  expect(await refresh({ session, full: true })).toMatchObject(result("full", 1));
  expect(await refresh({ ...target, full: true })).toMatchObject(result("full", 1));
  expect(await refresh({ session })).toMatchObject(result("unchanged", 1));
  await f.json("computer.observe", { session, windows: [] });
  const unselected = await refresh();
  expect(unselected).toMatchObject({ ok: true });
  expect(unselected?.result).not.toHaveProperty("apps.0.windows.0.axTree.revision");
  expect(await f.json("computer.observe", { session, windows: [1] })).toMatchObject(
    result("full", 2),
  );
  helper.get.mockResolvedValueOnce({ ...sample, truncated: true });
  const partial = await refresh();
  expect(partial).toMatchObject({ ok: true });
  expect(partial?.result).not.toHaveProperty("apps.0.windows.0.axTree.revision");
  expect(await refresh()).toMatchObject(result("full", 3));
  helper.act.mockRejectedValueOnce(new ComputerUseError("action_outcome_unknown"));
  expect(await f.json("computer.act", input(session))).toMatchObject(
    error("action_outcome_unknown"),
  );
  expect(await refresh()).toMatchObject(result("full", 4));
  for (const args of [
    { ...target, since: {} },
    { session, full: 1 },
    { ...target, full: null },
  ])
    expect(await refresh(args)).toMatchObject(error("invalid_request"));
  for (const extra of [{ since: {} }, { full: true }, { disableDiffing: true }])
    expect(await f.json("computer.act", { ...input(session), ...extra })).toMatchObject(
      error("invalid_request"),
    );
  expect(helper.act).toHaveBeenCalledTimes(2);
});

it("replaces a selection, reads additions once and refreshes only the selected windows", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  const observe = (windows: number[]) => f.json("computer.observe", { session, windows });
  const refresh = () => f.json("computer.refresh", { session });
  const summary = (windowId: number, observed: boolean) => ({ windowId, title, observed });
  const read = (id: number) => ({
    ...summary(id, true),
    axTree: { type: "full", lines: [tree] },
    truncated: false,
  });
  const result = (...windows: unknown[]) => ({
    apps: [{ session, bundleId: window.bundleId, windows }],
  });
  expect((await observe([1, 2]))?.result).toEqual(result(summary(1, true), read(2)));
  expect((await observe([2]))?.result).toEqual(result(summary(1, false), summary(2, true)));
  expect((await refresh())?.result).toEqual(result(summary(1, false), read(2)));
  expect((await observe([]))?.result).toEqual(result(summary(1, false), summary(2, false)));
  expect(await f.json("computer.refresh", { session, windowId: 1 })).toMatchObject({
    result: { windowId: 1, apps: [{ windows: [{ observed: false, axTree: { type: "full" } }] }] },
  });
  expect((await refresh())?.result).toEqual(result(summary(1, false), summary(2, false)));
  const requests = helper.readWindows.mock.calls.map(([params]) => params.windows);
  expect(requests).toEqual([[2], [], [2], [], []]);
  expect(helper.bind).toHaveBeenCalledTimes(1);
  expect(helper.unbind).not.toHaveBeenCalled();
});

it("rejects legacy and invalid selections without clearing the current selection", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  for (const args of [
    { session },
    { session, element: 3 },
    { session, windows: [0] },
    { session, windows: [1, 1] },
    { session, windows: [], screenshot: false },
    { windows: [1] },
  ]) {
    expect(await f.json("computer.observe", args)).toMatchObject(error("invalid_request"));
  }
  for (const args of [
    { session, windows: [] },
    { session, screenshot: true },
    { session, element: 1 },
    { session, windowId: null },
    {},
  ]) {
    expect(await f.json("computer.refresh", args)).toMatchObject(error("invalid_request"));
  }
  expect(helper.readWindows).not.toHaveBeenCalled();
  helper.readWindows.mockRejectedValueOnce(new ComputerUseError("window_unavailable"));
  expect(await f.json("computer.observe", { session, windows: [7] })).toMatchObject(
    error("window_unavailable"),
  );
  helper.readWindows.mockResolvedValueOnce({ binding: nativeId, windows: [] });
  expect(await f.json("computer.refresh", { session })).toMatchObject({
    result: { apps: [{ session, windows: [] }] },
  });
  expect(await f.json("computer.refresh", { session })).toMatchObject({
    result: {
      apps: [
        {
          session,
          windows: [
            { windowId: 1, observed: true, axTree: { type: "full" } },
            { windowId: 2, observed: false },
          ],
        },
      ],
    },
  });
  expect(helper.readWindows.mock.calls.map(([params]) => params.windows)).toEqual([[7], [1], [1]]);
});

it("advertises only the window operations, with their usage and the guide", async () => {
  const info = await makeHost().info();
  expect(info.actions.sort()).toEqual(
    [
      "computer.act",
      "computer.bind",
      "computer.refresh",
      "computer.observe",
      "computer.unbind",
      "computer.getApps",
    ].sort(),
  );
  expect(Object.keys(info.usage).sort()).toEqual(info.actions);
  expect(info.capability.guide).toBe(COMPUTER_USE_GUIDE);
  expect(info.capability.sessionApi).toBe(8);
  expect(info.capability).not.toHaveProperty("sessionScopes");
});

it("describes every window operation, turned on only once the grants are there", async () => {
  mock.optedIn = false;
  const { actions, capability } = await makeHost().info();
  const describe = (state: string) =>
    abilitiesOf({ actions, capabilities: [{ ...capability, state }] });
  const [windows, ...others] = describe(capability.state);
  expect(others).toEqual([]);
  expect(windows).toMatchObject({ id: "computer_use", on: false });
  expect(windows.tools.map(({ name }) => name).sort()).toEqual(actions.sort());
  expect(describe("on")).toMatchObject([{ id: "computer_use", on: true }]);
});

it("publishes no usage or guide while the helper is missing or this Mac cannot run it", async () => {
  mock.available.mockReturnValue(false);
  const info = await makeHost().info();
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
  helper.bind.mockImplementation(async (params) => {
    order.push("bind:start");
    await delay(5);
    order.push("bind:end");
    return boundApp(params);
  });
  const f = executor();
  const [listed, bound] = await Promise.all([
    f.json("computer.getApps", {}, peer),
    f.json("computer.bind", app(1), other),
  ]);
  expect(listed).toMatchObject({ ok: true });
  expect(bound).toMatchObject({ ok: true, result: { apps: [{ session: expect.any(String) }] } });
  expect(order).toEqual(["windows:start", "windows:end", "bind:start", "bind:end"]);
  expect(mock.launch).toHaveBeenCalledTimes(1);
  const session = bound!.result.apps[0].session;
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
  const windows = f.json("computer.getApps");
  const bind = f.json("computer.bind", app(1));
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
  const host = makeHost();
  cleanups.push(() => host.disconnect());
  const windows = runHost(host, "computer.getApps");
  const bind = runHost(host, "computer.bind", app(1));
  await expect.poll(() => mock.launch.mock.calls.length).toBe(1);
  host.disconnect();
  finish(stale);

  for (const result of await Promise.all([windows, bind]))
    expect(result).toMatchObject(error("connection_closed"));
  expect(stale.close).toHaveBeenCalledTimes(1);
  expect(stale.windows).not.toHaveBeenCalled();
  expect(stale.bind).not.toHaveBeenCalled();
  expect(stale.accessStatus).not.toHaveBeenCalled();
  expect(
    await runHost(host, "computer.refresh", { windowId: 1, session: nativeId }, other),
  ).toMatchObject(error("session_expired"));
});

it("keeps the reconnected session when the previous connection's launch finishes", async () => {
  const finish = holdLaunch();
  const stale = fakeHelper();
  const fresh = fakeHelper();
  mock.launch.mockResolvedValueOnce(fresh);
  const host = makeHost();
  cleanups.push(() => host.disconnect());
  const windows = runHost(host, "computer.getApps");
  await expect.poll(() => mock.launch.mock.calls.length).toBe(1);
  host.disconnect();
  const bound = await runHost(host, "computer.bind", app(1), other);
  if (!bound.ok) throw new Error(bound.error.code);
  const {
    apps: [{ session }],
  } = bound.result as Projection;
  finish(stale);

  expect(await windows).toMatchObject(error("connection_closed"));
  expect(stale.close).toHaveBeenCalledTimes(1);
  expect(stale.windows).not.toHaveBeenCalled();
  expect(await runHost(host, "computer.refresh", { windowId: 1, session }, other)).toMatchObject({
    ok: true,
  });
  expect(fresh.get).toHaveBeenCalledTimes(1);
  expect(fresh.closed).toBe(false);
  expect(mock.launch).toHaveBeenCalledTimes(2);
});

it("refuses a session call before the helper started with session_expired", async () => {
  const f = executor();
  expect(await f.json("computer.refresh", { windowId: 1, session: nativeId })).toMatchObject(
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
  const host = makeHost();
  cleanups.push(() => host.disconnect());
  const pending = runHost(host, "computer.getApps");
  await expect.poll(() => mock.launch.mock.calls.length).toBe(1);
  host.disconnect();
  const next = runHost(host, "computer.bind", app(1));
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
  const pending = f.json("computer.getApps");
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
        HELPER,
        { isOptedIn: () => true },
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
        ? connector.run(other, "computer.bind", app(1))
        : connector
            .runBinary(other, "computer.bind", app(1), new Uint8Array())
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

it("rechecks the grants when one disappears during an action and preserves its progress", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  helper.act.mockRejectedValueOnce(
    new ComputerUseError("screen_recording_permission_required", { completedSteps: 0 }),
  );
  helper.recheckAccess.mockResolvedValueOnce({
    status: "needs_system_permission",
    revision: 2,
    missing: ["screen_recording"],
  });
  const reply = await f.json("computer.act", input(session));
  expect(reply?.error).toMatchObject({
    code: "screen_recording_permission_required",
    kind: "unavailable",
    message: expect.stringMatching(/Screen Recording.*Continue in chat/),
    details: {
      code: "screen_recording_permission_required",
      completedSteps: 0,
      failedStep: 0,
      missing: ["screen_recording"],
    },
  });
  expect(helper.recheckAccess).toHaveBeenCalledTimes(1);
});

it("returns stale for revoked sessions without rechecking the grants", async () => {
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
  });
  await settle();
  for (const [operation, args] of [
    ["computer.refresh", { windowId: 1, session }],
    ["computer.act", input(session)],
    ["computer.unbind", { session }],
  ] as const)
    expect(await f.json(operation, args)).toMatchObject({
      error: { kind: "stale", code: "session_expired" },
    });
  expect(helper.recheckAccess).not.toHaveBeenCalled();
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
  const binding = f.json("computer.bind", app(1));
  await settle();
  if (grant !== "already restored at next watch") {
    notify({
      status: "needs_system_permission",
      revision: 2,
      missing: ["accessibility"],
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
            details: { missing: ["accessibility"] },
          },
        },
  );
  expect(helper.closed).toBe(true);
  expect(helper.recheckAccess).not.toHaveBeenCalled();
});

it("clears dead sessions when permissions revoke and recover between watches", async () => {
  const helper = fakeHelper();
  let nextBinding = 0;
  helper.bind.mockImplementation(async (params) =>
    boundApp(params, `00000000-0000-4000-8000-${String(++nextBinding).padStart(12, "0")}`),
  );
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
    const bound = await f.json("computer.bind", app(w));
    sessions.push((bound as { result: Projection }).result.apps[0].session);
  }
  expect(await f.json("computer.bind", app(9))).toMatchObject({
    error: { code: "too_many_sessions", kind: "unavailable" },
  });
  notify({ status: "authorized", revision: 3 });
  await settle();
  expect(await f.json("computer.refresh", { windowId: 1, session: sessions[0] })).toMatchObject({
    error: { code: "session_expired", kind: "stale" },
  });
  expect(helper.get).not.toHaveBeenCalled();
  expect(await f.json("computer.bind", app(9))).toMatchObject({
    ok: true,
    result: { apps: [{ windows: [{ windowId: 9 }] }] },
  });
});

it("reports interrupted when the helper exits while rechecking the grants", async () => {
  const helper = fakeHelper();
  helper.initialAccess = {
    status: "needs_system_permission",
    revision: 1,
    missing: ["screen_recording"],
  };
  helper.recheckAccess.mockImplementation(async () => {
    helper.close(new ComputerUseError("session_stopped"));
    throw new ComputerUseError("session_stopped");
  });
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  expect(await f.json("computer.getApps")).toMatchObject({
    ok: false,
    error: { code: "session_stopped", kind: "interrupted" },
  });
});

it("starts a new helper when the running one ends to see a new Screen Recording grant", async () => {
  const stale = fakeHelper();
  stale.initialAccess = {
    status: "needs_system_permission",
    revision: 1,
    missing: ["screen_recording"],
  };
  stale.recheckAccess.mockImplementation(async () => {
    stale.close(new ComputerUseError("restart_required"));
    throw new ComputerUseError("restart_required");
  });
  const fresh = fakeHelper();
  mock.launch.mockResolvedValueOnce(stale).mockResolvedValueOnce(fresh);
  const f = executor();
  expect(await f.json("computer.getApps")).toMatchObject({ ok: true });
  expect(mock.launch).toHaveBeenCalledTimes(2);
  expect(fresh.windows).toHaveBeenCalledTimes(1);
});

it("names missing permissions and rechecks them for a call that starts work", async () => {
  const helper = fakeHelper();
  const missing: Results["access_status"] = {
    status: "needs_system_permission",
    revision: 1,
    missing: ["screen_recording"],
  };
  helper.initialAccess = missing;
  helper.recheckAccess.mockResolvedValue(missing);
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  expect(await f.json("computer.getApps")).toMatchObject({
    ok: false,
    error: {
      code: "needs_system_permission",
      message: expect.stringContaining("Screen Recording"),
      kind: "unavailable",
      details: {
        code: "needs_system_permission",
        missing: ["screen_recording"],
      },
    },
  });
  expect(helper.recheckAccess).toHaveBeenCalledTimes(1);
  helper.recheckAccess.mockResolvedValueOnce({ status: "authorized", revision: 2 });
  expect(await f.json("computer.getApps")).toMatchObject({ ok: true });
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
  expect(
    await f.json("computer.refresh", { windowId: 1, session, screenshot: true }),
  ).toMatchObject(error("screenshot_requires_binary"));
  const observed = await f.binary("computer.refresh", { windowId: 1, session, screenshot: true });
  expect(observed.response).toMatchObject({
    ok: true,
    result: { apps: [{ session }], screenshot: { mimeType: "image/png", bytes: png.length } },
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

it("shares and caches permission probes by helper path until the TTL expires", async () => {
  let now = 0;
  const probePermissions = rs.fn(async () => true);
  const host = makeHost({ probePermissions, now: () => now });
  const info = () => host.info().then(({ capability }) => capability.state);
  expect(probePermissions).not.toHaveBeenCalled();
  expect(await Promise.all([info(), info()])).toEqual(["on", "on"]);
  now = 29_999;
  expect(await info()).toBe("on");
  expect(probePermissions).toHaveBeenCalledTimes(1);
  now = 30_000;
  probePermissions.mockResolvedValueOnce(false);
  expect(await info()).toBe("on");
  await settle();
  expect(await info()).toBe("needs_permission");
  expect(probePermissions).toHaveBeenCalledTimes(2);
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

it("discards oversized screenshots and tells the agent to read state after an unknown outcome", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const session = await f.bind();
  const oversize = Buffer.alloc(PNG_LIMIT + 1);
  helper.get.mockResolvedValueOnce({
    ...state,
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
  expect(
    await f.binary("computer.refresh", { windowId: 1, session, screenshot: true }),
  ).toMatchObject({
    response: error("output_too_large"),
    body: Buffer.alloc(0),
  });
  helper.act.mockRejectedValueOnce(new ComputerUseError("action_outcome_unknown"));
  expect(await f.json("computer.act", input(session))).toMatchObject({
    ok: false,
    error: { code: "action_outcome_unknown", message: expect.stringContaining("computer.refresh") },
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
    await f.json("computer.act", { session, windowId: 1, steps: [{ type: "click", element: 1 }] }),
  ).toMatchObject({
    ok: true,
  });
  expect(helper.act).toHaveBeenLastCalledWith(
    {
      binding: nativeId,
      window: 1,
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
  const recovery = "Ask the person to clear the covering window, then call computer.refresh again.";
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
        'Ask the person to move the covering window from "TextEdit", then call computer.refresh again.',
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

it("names the app whose window covers the screen instead of asking to unlock", async () => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const f = executor();
  const code = "screen_covered";
  const occluder = {
    pid: 505,
    bundleId: "com.example.cover",
    app: "Cover",
    layer: 2147483631,
    window: 4754,
    bounds: [0, 0, 1920, 1080],
  } satisfies NonNullable<ComputerUseError["occluder"]>;
  helper.windows.mockRejectedValueOnce(new ComputerUseError(code, { occluder }));
  expect(await f.json("computer.getApps")).toEqual({
    type: "response",
    ok: false,
    error: {
      code,
      kind: "blocked",
      message: expect.stringMatching(/^A window from "Cover" covers .*The Mac is not locked\./),
      details: { code, occluder },
    },
  });
  helper.windows.mockRejectedValueOnce(new ComputerUseError(code));
  expect(await f.json("computer.getApps")).toMatchObject({
    error: {
      code,
      kind: "blocked",
      message: expect.stringMatching(/^Another app's window covers/),
    },
  });
});

it("ends a session after 3 idle minutes and closes the helper with the last one", async () => {
  rs.useFakeTimers();
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const host = makeHost();
    cleanups.push(() => host.disconnect());
    const bound = async (window: number) =>
      ((await runHost(host, "computer.bind", app(window))) as { result: Projection }).result.apps[0]
        .session;
    const first = await bound(1);
    const second = await bound(2);
    await rs.advanceTimersByTimeAsync(2 * 60_000);
    expect(await runHost(host, "computer.refresh", { windowId: 1, session: second })).toMatchObject(
      {
        ok: true,
      },
    );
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
    expect(await runHost(host, "computer.refresh", { windowId: 1, session: second })).toMatchObject(
      error("session_expired"),
    );
  } finally {
    rs.useRealTimers();
  }
});

it("holds reads and idle cleanup behind the native reply to a timed-out act", async () => {
  rs.useFakeTimers();
  const host = makeHost({ idleMs: 1000 });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const bind = async (window: number) => {
      const result = await runHost(host, "computer.bind", app(window));
      if (!result.ok) throw new Error(result.error.code);
      return (result.result as Projection).apps[0].session;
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
      return { ...state, settled: true, binding: nativeId, dispatched: true, completedSteps: 1 };
    });
    const act = runHost(host, "computer.act", input(active));
    await rs.advanceTimersByTimeAsync(500);
    const read = runHost(host, "computer.refresh", { windowId: 1, session: active });
    await rs.advanceTimersByTimeAsync(0);
    expect(helper.unbind).not.toHaveBeenCalled();
    expect(helper.get).not.toHaveBeenCalled();
    expect(helper.closed).toBe(false);

    reply();
    expect(await act).toMatchObject(error("action_outcome_unknown"));
    expect(await read).toMatchObject({ ok: true });
    expect(helper.unbind).toHaveBeenCalledTimes(1);
    expect(
      await runHost(host, "computer.refresh", { windowId: 1, session: expired }),
    ).toMatchObject(error("session_expired"));
    expect(await runHost(host, "computer.refresh", { windowId: 1, session: active })).toMatchObject(
      {
        ok: true,
      },
    );
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("delivers a new session whose bind reply came after the deadline, and leaves the others alone", async () => {
  const host = makeHost();
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const session = async (window: number) => {
      const result = await runHost(host, "computer.bind", app(window));
      if (!result.ok) throw new Error(result.error.code);
      return (result.result as Projection).apps[0].session;
    };
    const other = await session(2);
    const reused = await session(3);
    const late = async (params: RequestParams["bind"], options?: RequestOptions) => {
      options!.onTimeout!(new ComputerUseError("request_timeout"));
      return boundApp(params);
    };
    helper.bind.mockImplementationOnce(late);
    const created = await runHost(host, "computer.bind", app(1));
    expect(created).toMatchObject({
      ok: true,
      result: { apps: [{ session: expect.stringMatching(/^s/) }] },
    });
    const fresh = (created as { result: Projection }).result.apps[0].session;
    expect(fresh).not.toBe(other);
    expect(await runHost(host, "computer.refresh", { windowId: 1, session: fresh })).toMatchObject({
      ok: true,
    });

    helper.bind.mockRejectedValueOnce(new ComputerUseError("app_in_use"));
    expect(await runHost(host, "computer.bind", app(3))).toMatchObject(error("app_in_use"));
    for (const id of [reused, other])
      expect(await runHost(host, "computer.refresh", { windowId: 1, session: id })).toMatchObject({
        ok: true,
      });
    expect(helper.unbind).not.toHaveBeenCalled();
    expect(helper.closed).toBe(false);
  } finally {
    host.disconnect();
  }
});

it("retries a failed idle unbind before another bind and keeps other sessions", async () => {
  rs.useFakeTimers();
  const host = makeHost({ idleMs: 1000 });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const first = await runHost(host, "computer.bind", app(1));
    await rs.advanceTimersByTimeAsync(500);
    const second = await runHost(host, "computer.bind", app(2));
    if (!first.ok || !second.ok) throw new Error("bind failed");
    const a = (first.result as Projection).apps[0].session;
    const b = (second.result as Projection).apps[0].session;
    helper.unbind.mockRejectedValueOnce(new ComputerUseError("internal_error"));
    await rs.advanceTimersByTimeAsync(500);
    expect(await runHost(host, "computer.refresh", { windowId: 1, session: a })).toMatchObject(
      error("session_expired"),
    );
    expect(helper.unbind).toHaveBeenCalledTimes(2);
    const again = await runHost(host, "computer.bind", app(1));
    expect(again).toMatchObject({
      ok: true,
      result: { apps: [{ session: expect.stringMatching(/^s/) }] },
    });
    expect((again as { result: Projection }).result.apps[0].session).not.toBe(a);
    await rs.advanceTimersByTimeAsync(250);
    expect(await runHost(host, "computer.refresh", { windowId: 1, session: b })).toMatchObject({
      ok: true,
    });
    expect(
      await runHost(host, "computer.refresh", {
        windowId: 1,
        session: (again as { result: Projection }).result.apps[0].session,
      }),
    ).toMatchObject({ ok: true });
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
  const host = makeHost();
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    await runHost(host, "computer.bind", app(1));
    await rs.advanceTimersByTimeAsync(179_999);
    const bound = await runHost(host, "computer.bind", app(2));
    if (!bound.ok) throw new Error(bound.error.code);
    const {
      apps: [{ session }],
    } = bound.result as Projection;
    const release = deferred<Results["unbind"]>();
    helper.unbind.mockReturnValueOnce(release.promise);
    await rs.advanceTimersByTimeAsync(1);
    expect(helper.unbind).toHaveBeenCalledTimes(1);
    const read = runHost(host, "computer.refresh", { windowId: 1, session });
    await rs.advanceTimersByTimeAsync(0);
    const dispatched = helper.get.mock.calls.length;
    release.resolve({ binding: nativeId, released: true });
    expect(await read).toMatchObject({ ok: true, result: { apps: [{ session }] } });
    expect(dispatched).toBe(1);
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("admits a bind at the session limit as soon as one idle unbind succeeds", async () => {
  rs.useFakeTimers();
  const host = makeHost({ idleMs: 1000 });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const bind = (window: number) => runHost(host, "computer.bind", app(window));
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
  const host = makeHost({ idleMs: 1000 });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    await runHost(host, "computer.bind", app(1));
    await rs.advanceTimersByTimeAsync(500);
    await runHost(host, "computer.bind", app(2));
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

it("allows a fresh bind after a failed idle release succeeds on retry", async () => {
  rs.useFakeTimers();
  const host = makeHost({ idleMs: 1000 });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const first = await runHost(host, "computer.bind", app(1));
    await rs.advanceTimersByTimeAsync(500);
    const sibling = await runHost(host, "computer.bind", app(2));
    if (!first.ok || !sibling.ok) throw new Error("bind failed");
    const old = (first.result as Projection).apps[0].session;
    let reject!: (error: ComputerUseError) => void;
    helper.unbind.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    await rs.advanceTimersByTimeAsync(500);
    expect(helper.unbind).toHaveBeenCalledTimes(1);
    helper.bind.mockRejectedValueOnce(new ComputerUseError("app_in_use"));
    const rebind = runHost(host, "computer.bind", app(1));
    await rs.advanceTimersByTimeAsync(0);
    expect(await rebind).toMatchObject(error("app_in_use"));
    reject(new ComputerUseError("internal_error"));
    await rs.advanceTimersByTimeAsync(0);
    const replacement = await runHost(host, "computer.bind", app(1));
    if (!replacement.ok) throw new Error(replacement.error.code);
    const {
      apps: [{ session }],
    } = replacement.result as Projection;
    expect(session).not.toBe(old);
    expect(await runHost(host, "computer.refresh", { windowId: 1, session })).toMatchObject({
      ok: true,
    });
    expect(await runHost(host, "computer.refresh", { windowId: 1, session: old })).toMatchObject(
      error("session_expired"),
    );
    expect(helper.unbind).toHaveBeenCalledTimes(2);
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
    const host = makeHost();
    cleanups.push(() => host.disconnect());
    const bound = await runHost(host, "computer.bind", app(1));
    if (!bound.ok) throw new Error(bound.error.code);
    await rs.advanceTimersByTimeAsync(150_000);
    const pending = host.prepare("computer.refresh", peer, {
      windowId: 1,
      session: (bound.result as Projection).apps[0].session,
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
  const host = makeHost();
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    for (let i = 0; i < 3; i++) {
      expect(await runHost(host, "computer.getApps")).toMatchObject({ ok: true });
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
  const host = makeHost();
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    helper.initialAccess = {
      status: "needs_system_permission",
      revision: 1,
      missing: ["accessibility"],
    };
    const auditing = host.prepare("computer.getApps", peer, {})!;
    const expired = rs.fn();
    void runHost(host, "computer.getApps").then(expired);
    await rs.advanceTimersByTimeAsync(44_999);
    expect(expired).not.toHaveBeenCalled();
    const first = host.prepare("computer.bind", peer, app(1))!;
    const second = runHost(host, "computer.bind", app(2));
    await rs.advanceTimersByTimeAsync(1);
    expect(expired.mock.calls).toMatchObject([[error("request_timeout")]]);
    expect(mock.launch).not.toHaveBeenCalled();
    expect((await auditing.run()).response).toMatchObject(error("request_timeout"));
    auditing.release();
    expect(helper.bind).not.toHaveBeenCalled();
    expect(helper.recheckAccess).not.toHaveBeenCalled();
    helper.initialAccess = { status: "authorized", revision: 2 };
    expect((await first.run()).response.ok).toBe(true);
    first.release();
    expect((await second).ok).toBe(true);
    expect(helper.bind.mock.calls.map(([params]) => params)).toEqual([app(1), app(2)]);
    expect(helper.windows).not.toHaveBeenCalled();
    expect(helper.recheckAccess).not.toHaveBeenCalled();
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it.each(["launch", "guide"])("bounds helper readiness while waiting for %s", async (phase) => {
  rs.useFakeTimers();
  const host = makeHost();
  try {
    const helper = fakeHelper();
    helper.initialAccess = {
      status: "needs_system_permission",
      revision: 1,
      missing: ["accessibility"],
    };
    let finish!: () => void;
    const promise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mock.launch.mockImplementationOnce(async () => {
      if (phase === "launch") await promise;
      return helper;
    });
    helper.recheckAccess.mockImplementationOnce(async () => {
      await promise;
      return { status: "authorized", revision: 2 };
    });
    const first = host.prepare("computer.getApps", peer, {})!;
    const reply = rs.fn();
    void runHost(host, "computer.getApps").then(reply);
    await rs.advanceTimersByTimeAsync(40_000);
    first.release();
    await rs.advanceTimersByTimeAsync(4_999);
    expect(reply).not.toHaveBeenCalled();
    await rs.advanceTimersByTimeAsync(1);
    expect(reply.mock.calls).toMatchObject([[error("request_timeout")]]);
    finish();
    await rs.advanceTimersByTimeAsync(0);
    expect(mock.launch).toHaveBeenCalledTimes(1);
    expect(mock.launch.mock.calls[0][0].startupTimeoutMs).toBe(5_000);
    expect(helper.recheckAccess).toHaveBeenCalledTimes(phase === "guide" ? 1 : 0);
    expect(helper.windows).not.toHaveBeenCalled();
    if (phase === "launch") expect(helper.closed).toBe(true);
  } finally {
    host.disconnect();
    rs.useRealTimers();
  }
});

it("keeps the permission guide closed when an action reports a missing grant after its deadline", async () => {
  let now = 0;
  const host = makeHost({ now: () => now });
  try {
    const helper = fakeHelper();
    mock.launch.mockResolvedValue(helper);
    const bound = await runHost(host, "computer.bind", app(1));
    if (!bound.ok) throw new Error(bound.error.code);
    const {
      apps: [{ session }],
    } = bound.result as Projection;
    helper.act.mockImplementationOnce(async () => {
      now += 45_000;
      throw new ComputerUseError("accessibility_permission_required", { completedSteps: 0 });
    });
    const reply = await runHost(host, "computer.act", input(session));
    expect(helper.recheckAccess).not.toHaveBeenCalled();
    expect(reply).toMatchObject({ error: { details: { completedSteps: 0 } } });
  } finally {
    host.disconnect();
  }
});

it("keeps the last listing's idle deadline across a background permission change", async () => {
  rs.useFakeTimers();
  const host = makeHost();
  try {
    const helper = fakeHelper();
    let update!: (access: Results["access_status"]) => void;
    helper.accessStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        update = resolve;
      }),
    );
    mock.launch.mockResolvedValue(helper);
    expect((await runHost(host, "computer.getApps")).ok).toBe(true);
    await rs.advanceTimersByTimeAsync(179_000);
    update({
      status: "needs_system_permission",
      revision: 2,
      missing: ["accessibility"],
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
    const host = makeHost();
    cleanups.push(() => host.disconnect());
    expect(await runHost(host, "computer.getApps")).toMatchObject({ ok: true });
    await rs.advanceTimersByTimeAsync(3 * 60_000 - 1);
    expect(helper.closed).toBe(false);
    await rs.advanceTimersByTimeAsync(1);
    expect(helper.closed).toBe(true);
  } finally {
    rs.useRealTimers();
  }
});

it("reports Computer Use not set up without probing the grants", async () => {
  const probePermissions = rs.fn(async () => true);
  mock.optedIn = false;
  const host = makeHost({ probePermissions });
  expect(await host.info()).toMatchObject({
    capability: { state: "not_set_up", optedIn: false },
    actions: expect.arrayContaining(["computer.getApps", "computer.act"]),
  });
  await settle();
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
  const host = makeHost({ probePermissions, coldProbeWaitMs: 10 });
  cleanups.push(() => host.disconnect());
  const info = () => host.info().then(({ capability }) => capability.state);
  expect(
    await Promise.race([Promise.all([info(), info()]), delay(500, "timeout", { ref: false })]),
  ).toEqual(["needs_permission", "needs_permission"]);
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
  const host = makeHost({ probePermissions, now: () => now });
  cleanups.push(() => host.disconnect());
  await runHost(host, "computer.getApps");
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

it("preserves an opt-out that arrives during a permission probe", async () => {
  let complete!: (granted: boolean) => void;
  const probePermissions = rs.fn(
    () =>
      new Promise<boolean>((resolve) => {
        complete = resolve;
      }),
  );
  const host = makeHost({ probePermissions });
  cleanups.push(() => host.disconnect());
  const info = host.info();
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(1);
  mock.optedIn = false;
  complete(true);
  expect((await info).capability.state).toBe("not_set_up");
});

it("retains the last definite permission state when a background probe times out", async () => {
  let now = 0;
  const probePermissions = rs.fn(async () => true);
  const host = makeHost({ probePermissions, now: () => now });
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
  "request_timeout",
  "connection_closed",
] as const)("reports a helper lost to %s to the running call and expires every session", async (code) => {
  const helper = fakeHelper();
  mock.launch.mockResolvedValue(helper);
  const host = makeHost();
  try {
    const sessions: string[] = [];
    for (const window of [1, 2]) {
      const bound = await runHost(host, "computer.bind", app(window));
      if (!bound.ok) throw new Error(bound.error.code);
      sessions.push((bound.result as Projection).apps[0].session);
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
      expect(await runHost(host, "computer.refresh", { windowId: 1, session })).toMatchObject({
        error: { kind: "stale", details: { code: "session_expired" } },
      });
    expect(helper.get).not.toHaveBeenCalled();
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
  const host = makeHost({
    now: () => now,
    launch: async () => helper as unknown as ComputerUseBridge,
  });
  try {
    const bound = await runHost(host, "computer.bind", app(1));
    if (!bound.ok) throw new Error("bind failed");
    const {
      apps: [{ session }],
    } = bound.result as Projection;
    const args = {
      session,
      windowId: 1,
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
    helper.act.mockRejectedValueOnce(
      new ComputerUseError("action_outcome_unknown", { completedSteps: 1 }),
    );
    expect(await runHost(host, "computer.act", args)).toMatchObject({
      error: { details: { code: "action_outcome_unknown", completedSteps: 1, failedStep: 1 } },
    });
    for (const code of ["element_unavailable", "capture_limit"] as const) {
      helper.act.mockRejectedValueOnce(new ComputerUseError(code, { completedSteps: 2 }));
      const result = await runHost(host, "computer.act", { ...args });
      expect(result.ok ? undefined : result.error.details).toEqual({
        code,
        completedSteps: 2,
        failedPhase: "refresh",
      });
    }
  } finally {
    host.disconnect();
  }
});
