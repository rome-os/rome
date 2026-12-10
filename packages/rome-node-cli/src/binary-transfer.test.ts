import { afterEach, describe, expect, it } from "@rstest/core";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { existsSync } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";
import { FRAME_TYPE, encodeFrame, encodeMeta, parseFrame, uuidBytes } from "@rome-os/node-core";
import { createNodeConfig, stopDaemon } from "@rome-os/node-core/client";
import { writePrivateJson } from "@rome-os/node-core/storage";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanup.splice(0).reverse()) await clean();
});

/**
 * Reserves a daemon port below the OS ephemeral ranges (Linux 32768+, macOS and Windows 49152+).
 * A `listen(0)` port comes from that range, so after it is released any outbound connection or
 * other test can take it before the daemon binds (EADDRINUSE). Ports here are only held by
 * explicit binds, and the check below skips any that are taken.
 */
async function freePort() {
  for (;;) {
    const port = 20000 + Math.floor(Math.random() * 12000);
    const server = createServer();
    const bound = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (!bound) continue;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
  }
}

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  return address.port;
}

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Condition timed out");
    await delay(20);
  }
}

/**
 * Relays text envelopes and binary frames between a real caller daemon and two real
 * `rome-node connect` hosts, rewriting the frame peer to the sender as the Gateway does.
 */
async function fixture(computerUse = false) {
  const root = await mkdtemp(join(tmpdir(), "rome-node-transfer-"));
  const port = await freePort();
  cleanup.push(() =>
    rm(root, { recursive: true, force: true, maxRetries: 5 }).catch((error) => {
      // A stopped daemon can hold observe.db open a little longer, and Windows refuses to remove
      // an open file. A leftover temporary directory is harmless there.
      if (process.platform !== "win32") throw error;
    }),
  );
  const identities = new Map<string, string>();
  const tokenFor = (letter: string) => `romedev_${letter.repeat(43)}`;
  const callerId = randomUUID();
  const deviceA = randomUUID();
  const deviceB = randomUUID();
  identities.set(tokenFor("c"), callerId);
  identities.set(tokenFor("a"), deviceA);
  identities.set(tokenFor("b"), deviceB);
  const online = new Map<string, WebSocket>();
  let binaryFrames = 0;
  const gateway = createServer();
  const sockets = new WebSocketServer({ server: gateway });
  sockets.on("connection", (socket, request) => {
    const self = identities.get(request.headers.authorization?.replace("Bearer ", "") ?? "");
    if (!self) {
      socket.close(4001);
      return;
    }
    online.set(self, socket);
    socket.on("close", () => {
      if (online.get(self) === socket) online.delete(self);
    });
    socket.on("message", (data, binary) => {
      if (binary) {
        binaryFrames++;
        const bytes = data as Buffer;
        const frame = parseFrame(bytes);
        if (!frame) {
          socket.close(1008);
          return;
        }
        const target = online.get(frame.peer);
        if (!target) {
          socket.send(
            encodeFrame({
              type: FRAME_TYPE.routeError,
              id: frame.id,
              peer: frame.peer,
              meta: encodeMeta({ code: "target_unavailable" }),
              body: new Uint8Array(),
            }),
          );
          return;
        }
        bytes.set(uuidBytes(self), 20);
        target.send(bytes);
        return;
      }
      const envelope = JSON.parse(data.toString());
      const target = online.get(envelope.to);
      if (target)
        target.send(JSON.stringify({ id: envelope.id, from: self, payload: envelope.payload }));
      else
        socket.send(JSON.stringify({ id: envelope.id, type: "error", code: "target_unavailable" }));
    });
  });
  cleanup.push(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  });
  const gatewayPort = await listen(gateway);
  const cloud = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (!identities.has(req.headers.authorization?.replace("Bearer ", "") ?? ""))
      res.writeHead(401).end(JSON.stringify({ error: "invalid_device_session" }));
    else if (req.url === "/v1/gateway/config")
      res.end(JSON.stringify({ gatewayUrl: `ws://127.0.0.1:${gatewayPort}` }));
    else if (req.url === "/api/account/devices")
      res.end(JSON.stringify({ items: [{ id: deviceA }, { id: deviceB }] }));
    else res.writeHead(404).end("{}");
  });
  const cloudUrl = `http://127.0.0.1:${await listen(cloud)}`;

  const helper = computerUse ? await headlessHelper(root) : undefined;
  function spawnCli(
    args: string[],
    directory: string,
    cwd = root,
    input?: Buffer,
    preload?: string,
    env?: NodeJS.ProcessEnv,
  ) {
    const child = spawn(process.execPath, [resolve("bin/rome-node.js"), ...args], {
      cwd,
      env: {
        ...process.env,
        HOME: directory,
        ROME_NODE_COMPUTER_USE_HELPER: join(root, "missing.app"),
        ROME_NODE_CONFIG_DIR: directory,
        ROME_NODE_DAEMON_PORT: String(port),
        ...(preload ? { NODE_OPTIONS: `--import=${preload}` } : {}),
        ...env,
      },
      stdio: "pipe",
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => stdout.push(data));
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    child.stdin.end(input);
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return { child, exited, stdout: () => Buffer.concat(stdout), stderr: () => stderr };
  }

  const hosts: Record<string, string> = {};
  let firstHost: ReturnType<typeof spawnCli> | undefined;
  for (const [letter, deviceId] of [
    ["a", deviceA],
    ["b", deviceB],
  ]) {
    const directory = join(root, `host-${letter}`);
    await mkdir(join(directory, "files"), { recursive: true });
    await writePrivateJson(join(directory, "credential.json"), {
      cloudUrl,
      token: tokenFor(letter),
      deviceId,
      name: `Host ${letter}`,
    });
    const testHelper = letter === "a" ? helper : undefined;
    const host = spawnCli(
      ["connect", "--cloud", cloudUrl],
      directory,
      join(directory, "files"),
      undefined,
      testHelper?.preload,
      {
        ROME_NODE_COMPUTER_USE_HELPER: testHelper?.appPath ?? join(root, "missing.app"),
      },
    );
    if (letter === "a") firstHost = host;
    cleanup.push(async () => {
      if (host.child.exitCode === null) host.child.kill();
      await host.exited;
    });
    hosts[deviceId] = join(directory, "files");
  }
  await until(() => online.has(deviceA) && online.has(deviceB));

  const caller = join(root, "caller");
  await writePrivateJson(join(caller, "caller.json"), {
    cloudUrl,
    token: tokenFor("c"),
  });
  cleanup.push(() => stopDaemon(createNodeConfig({ directory: caller, port })));
  const cli = async (args: string[], input?: Buffer, env?: NodeJS.ProcessEnv) => {
    const run = spawnCli(args, caller, root, input, undefined, env);
    const code = await run.exited;
    return { code, stdout: run.stdout(), stderr: run.stderr() };
  };
  const reconnect = async () => {
    const previous = online.get(deviceA);
    previous?.close(1012);
    await until(() => online.has(deviceA) && online.get(deviceA) !== previous);
  };
  const setPermission = async (permission: "execution" | "computer-use", mode: "on" | "off") => {
    const previous = online.get(deviceA);
    const command = spawnCli(
      [permission, mode],
      join(root, "host-a"),
      root,
      undefined,
      helper?.preload,
      {
        ROME_NODE_COMPUTER_USE_HELPER: helper?.appPath,
      },
    );
    expect(await command.exited).toBe(0);
    await until(() => online.has(deviceA) && online.get(deviceA) !== previous);
  };
  const revoke = () => online.get(deviceA)?.close(4001);
  return {
    root,
    deviceA,
    deviceB,
    hosts,
    cli,
    caller,
    reconnect,
    hostSocket: () => online.get(deviceA),
    setPermission,
    revoke,
    firstHost: firstHost!,
    binaryFrames: () => binaryFrames,
  };
}

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=",
  "base64",
);

async function headlessHelper(root: string) {
  const appPath = join(root, "Rome Computer Use.app");
  const executable = join(appPath, "Contents", "MacOS", "RomeComputerUse");
  await mkdir(join(appPath, "Contents", "MacOS"), { recursive: true });
  await writeFile(executable, "");
  await writeFile(
    join(appPath, "Contents/Info.plist"),
    "<plist><dict><key>CFBundleVersion</key><string>13</string></dict></plist>",
  );
  await chmod(executable, 0o700);
  const preload = join(root, "headless-helper.mjs");
  // The run folder of the user's one helper. A short real path keeps the socket within its limit.
  const runDirectory = await mkdtemp(
    join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "rnh-"),
  );
  await chmod(runDirectory, 0o700);
  cleanup.push(() => rm(runDirectory, { recursive: true, force: true }));
  const socketPath = join(runDirectory, "helper.sock");
  const bridgeModule = pathToFileURL(resolve("../rome-node-core/dist/computer-use/bridge.js")).href;
  await writeFile(
    preload,
    `
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { ComputerUseBridge } from ${JSON.stringify(bridgeModule)};
import { FrameDecoder, encodeFrame } from ${JSON.stringify(new URL("frames.js", bridgeModule).href)};
const discovery = new URL("discovery.js", ${JSON.stringify(bridgeModule)}).href;
registerHooks({ load(url, context, next) {
  if (url !== discovery) return next(url, context);
  return { format: "module", shortCircuit: true, source: \`
    export * from \${JSON.stringify(discovery + "?headless")};
    import { discoverHelper as discover, findInstalledHelper as findInstalled } from \${JSON.stringify(discovery + "?headless")};
    export function discoverHelper() {
      return discover({ platform: "darwin", stagedAppPath: null });
    }
    export function findInstalledHelper() {
      return findInstalled({ platform: "darwin", stagedAppPath: null });
    }
  \` };
}});
const launch = ComputerUseBridge.launch.bind(ComputerUseBridge);
ComputerUseBridge.launch = (options) => launch({
  ...options, verifyBundle() {}, socketPath: ${JSON.stringify(socketPath)},
  async launcher({ socketPath }) {
    writeFileSync(${JSON.stringify(join(root, "helper-socket-path"))}, socketPath);
    const instance = randomUUID();
    const bindings = new Map();
    const png = Buffer.from(${JSON.stringify(png.toString("base64"))}, "base64");
    const window = { window: 9, title: "private-window-name", appName: "Fake", bundleName: "Fake", bundleId: "test.fake", bounds: [0, 0, 1, 1] };
    const tree = ['window', '1 AXWindow {"title":"private-ax-text"}', 'menuBar','2 AXMenuBarItem {"actions":["AXPress"]}', 'popups','3 AXSheet {}','  4 AXButton {"actions":["AXPress"]}'].join("\\n");
    const server = createServer((socket) => {
      socket.on("close", () => server.close());
      const decoder = new FrameDecoder(({ id, method, params, queueWaitMs }) => () => {
        if (queueWaitMs) socket.write(encodeFrame({v:1,id,event:"started"}));
        let result;
        let body;
        const binding = params?.binding;
        switch (method) {
          case "hello": {
            if (params.nonce !== undefined || params.proof !== undefined) throw new Error("hello carries no launch secret");
            result = { sessionApi: 5, build: 13, instance, helperPid: process.pid, locale: "en", ...(params.includeAccess && { access: { status: "authorized", revision: 1 } }) };
            break;
          }
          case "windows":
          result = {windows: [9, 10, 11].map(id => {
            const held = bindings.get(id);
            return {...window, window: id, ...(id === 9 && {focused:true}), ownership: held ? "mine" : "free",
              ...(held && {binding: held.binding})};
          })}; break;
          case "access_status": return;
          case "bind": {
            const binding = bindings.get(params.window)?.binding ?? randomUUID();
            bindings.set(params.window, {binding});
            result = {binding, window:{...window, window:params.window}};
            break;
          }
          case "unbind":
            for (const [id, held] of bindings) if (held.binding === binding) bindings.delete(id);
            result = { binding, released: true }; break;
          case "observe": {
            result = { binding, tree, truncated: false };
            if (params.screenshot) {
              result.screenshot = { mimeType: "image/png", width: 1, height: 1, bytes: png.length };
              body = png;
            }
            break;
          }
          case "act": {
            const failed = params.steps.findIndex(step => step.type === "perform" &&
              !([2,4].includes(step.element) && step.action === "AXPress"));
            if (failed >= 0) {
              socket.write(encodeFrame({v:1,id,ok:false,error:{code:"action_unavailable",completedSteps:failed}}));
              return;
            }
            result = { binding, dispatched: true, completedSteps: params.steps.length };
            if (params.observe) Object.assign(result, {tree, truncated:false, settled:true});
            if (params.observe?.screenshot) {
              result.screenshot = { mimeType:"image/png", width:1, height:1, bytes:png.length };
              body = png;
            }
            break;
          }
          default: throw new Error(method);
        }
        socket.write(encodeFrame({ v: 1, id, ok: true, result }, body));
      });
      socket.on("data", (data) => decoder.push(data));
    });
    rmSync(socketPath, { force: true });
    server.listen(socketPath);
    await once(server, "listening");
    chmodSync(socketPath, 0o600);
  }
});
`,
  );
  return { appPath, preload: pathToFileURL(preload).href };
}

it.skipIf(process.platform === "win32")(
  "serves Computer Use with no approval and transfers PNG over Gateway frames without desktop access",
  async () => {
    const f = await fixture(true);
    const optInPath = join(f.root, "host-a", ".rome-computer-use", "opt-in.json");
    const describe = await f.cli(["device", "describe", f.deviceA]);
    expect(describe.stderr).toBe("");
    expect(JSON.parse(describe.stdout.toString())).toMatchObject({
      ok: true,
      result: {
        capabilities: [
          {
            id: "computer_use",
            prefix: "computer",
            state: "not_set_up",
            optedIn: false,
            personal: true,
            actions: expect.arrayContaining(["computer.observe"]),
            guide: expect.stringContaining("needs_system_permission"),
          },
        ],
        usage: {
          "computer.observe": expect.stringContaining("--output FILE"),
          "computer.act": expect.stringContaining("click {element}"),
          "computer.unbind": expect.stringContaining("done"),
        },
        actions: expect.arrayContaining([
          "computer.windows",
          "computer.bind",
          "computer.unbind",
          "computer.observe",
          "computer.act",
        ]),
      },
    });
    expect(JSON.parse(describe.stdout.toString()).result.actions).not.toContain(
      "computer.request_access",
    );
    await expect(access(optInPath)).rejects.toMatchObject({ code: "ENOENT" });
    const offline = randomUUID();
    for (const flags of [[], ["--output", "offline.png"]]) {
      const result = await f.cli(["device", "run", offline, "computer.windows", ...flags]);
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout.toString()).error).toMatchObject({
        kind: "unavailable",
        code: "target_unavailable",
        details: { code: "target_unavailable" },
        message: expect.stringContaining("reconnect"),
      });
    }
    await expect(access(join(f.root, "offline.png"))).rejects.toMatchObject({ code: "ENOENT" });
    const run = async (action: string, args: unknown = {}, flags: string[] = [], code = 0) => {
      const reply = await f.cli([
        "device",
        "run",
        f.deviceA,
        `computer.${action}`,
        "--args",
        JSON.stringify(args),
        ...flags,
      ]);
      expect(reply.code).toBe(code);
      return JSON.parse(reply.stdout.toString());
    };
    // The first window call starts the helper. Nobody approves it.
    const listed = (await run("windows")).result.windows[0];
    expect(listed).toMatchObject({ window: 9 });
    expect(listed).not.toHaveProperty("ownership");
    expect(JSON.parse(await readFile(optInPath, "utf8"))).toMatchObject({
      version: 1,
      optedIn: true,
      source: "request_access",
    });
    const {
      result: { session },
    } = await run("bind", { window: 9 });
    expect((await run("bind", { window: 9 })).result.session).toBe(session);
    const bound = (await run("windows")).result.windows[0];
    expect(bound).not.toHaveProperty("ownership");
    expect(bound).not.toHaveProperty("session");
    const approved = await f.cli(["device", "describe", f.deviceA]);
    expect(JSON.parse(approved.stdout.toString())).toMatchObject({
      result: { capabilities: [{ id: "computer_use", state: "on", optedIn: true }] },
    });
    expect(await run("observe", { session })).toMatchObject({
      result: { session, tree: expect.stringContaining("private-ax-text") },
    });
    expect(await run("observe", { session, screenshot: true }, [], 1)).toMatchObject({
      error: { code: "screenshot_requires_binary" },
    });
    expect(
      await run("observe", { session, screenshot: true }, ["--output", "window.png"]),
    ).toMatchObject({ result: { screenshot: { bytes: png.length, mimeType: "image/png" } } });
    expect(await readFile(join(f.root, "window.png"))).toEqual(png);
    // A shell in a chat others read runs a personal capability's action too.
    const shared = await f.cli(
      ["device", "run", f.deviceA, "computer.observe", "--args", JSON.stringify({ session })],
      undefined,
      { ROME_TURN_AUDIENCE: "shared" },
    );
    expect(shared.code).toBe(0);
    const privateText = "private-input-text";
    const act = {
      session,
      steps: [
        { type: "type_text", text: privateText },
        { type: "key_press", key: "cmd+s" },
      ],
    };
    expect(await run("act", act)).toMatchObject({ result: { session, dispatched: true } });
    const popupSteps = [
      { type: "perform", element: 2, action: "AXPress" },
      { type: "perform", element: 4, action: "AXPress" },
    ];
    expect(await run("act", { session, steps: popupSteps, observe: true })).toMatchObject({
      result: { completedSteps: 2, tree: expect.stringContaining("popups\n3 AXSheet") },
    });
    expect(
      await run(
        "act",
        {
          session,
          steps: [
            ...popupSteps,
            { type: "perform", element: 4, action: "AXDelete" },
            ...popupSteps,
          ],
        },
        [],
        1,
      ),
    ).toMatchObject({
      error: { code: "action_unavailable", details: { completedSteps: 2, failedStep: 2 } },
    });
    const withCapture = { ...act, observe: { screenshot: true } };
    expect(await run("act", withCapture, ["--output", "-"], 1)).toMatchObject({
      error: { code: "screenshot_requires_binary" },
    });
    expect(await run("act", withCapture, ["--output", "after.png"])).toMatchObject({
      result: { completedSteps: 2, tree: expect.stringContaining("AXWindow"), settled: true },
    });
    expect(await readFile(join(f.root, "after.png"))).toEqual(png);
    const badCapture = {
      ...withCapture,
      steps: [{ type: "perform", element: 4, action: "AXDelete" }],
    };
    expect(await run("act", badCapture, ["--output", "after.png"], 1)).toMatchObject({
      error: { code: "action_unavailable" },
    });
    expect(await readFile(join(f.root, "after.png"))).toEqual(png);
    const directory = join(f.root, "capture-directory");
    await mkdir(directory);
    const rejected = await f.cli([
      "device",
      "run",
      f.deviceA,
      "computer.observe",
      "--args",
      JSON.stringify({ session, screenshot: true }),
      "--output",
      directory,
    ]);
    expect(rejected.code).toBe(1);
    expect(await readdir(directory)).toEqual([]);
    expect((await readdir(f.root)).filter((name) => name.endsWith(".part"))).toEqual([]);
    expect(await run("unbind", { session })).toMatchObject({ result: { session, released: true } });
    expect(await run("observe", { session }, [], 1)).toMatchObject({
      error: { code: "session_expired", message: expect.stringContaining("computer.bind") },
    });

    const unavailable = await f.cli(["device", "run", f.deviceB, "computer.windows"]);
    expect(unavailable.code).toBe(1);
    expect(JSON.parse(unavailable.stdout.toString())).toMatchObject({
      error: {
        code:
          process.platform === "darwin"
            ? "computer_use_helper_missing"
            : "computer_use_unsupported_platform",
      },
    });
    const audit = new DatabaseSync(join(f.root, "host-a", "audit", "audit.db"), { readOnly: true });
    const activity = new DatabaseSync(join(f.caller, "observe.db"), { readOnly: true });
    try {
      const host = JSON.stringify(
        audit.prepare("SELECT record FROM events WHERE action LIKE 'computer.%'").all(),
      );
      const caller = JSON.stringify(
        activity.prepare("SELECT args FROM actions WHERE action LIKE 'computer.%'").all(),
      );
      for (const log of [host, caller]) {
        expect(log).toContain("type_text");
        for (const secret of [
          privateText,
          "cmd+s",
          "private-window-name",
          "private-ax-text",
          png.toString("base64"),
        ])
          expect(log).not.toContain(secret);
      }
      expect(audit.prepare("SELECT COUNT(*) AS rows FROM content").get()).toEqual({ rows: 0 });
    } finally {
      audit.close();
      activity.close();
    }
    // A new connection ends every session; the next bind opens a new one.
    const before = (await run("bind", { window: 9 })).result.session;
    await f.reconnect();
    expect(await run("observe", { session: before }, [], 1)).toMatchObject({
      error: { code: "session_expired" },
    });
    const rebound = await run("bind", { window: 9 });
    expect(rebound.result.session).not.toBe(before);
    // The fake helper, like the real one, stops serving once its last host leaves.
    const socketPath = await readFile(join(f.root, "helper-socket-path"), "utf8");
    await expect(access(socketPath)).resolves.toBeUndefined();
    f.revoke();
    expect(await f.firstHost.exited).toBe(1);
    await until(() => !existsSync(socketPath));
  },
  30_000,
);

it.skipIf(process.platform === "win32")(
  "keeps the host connected during helper updates",
  async () => {
    const f = await fixture(true);
    const originalSocket = f.hostSocket();
    const helper = join(f.root, "Rome Computer Use.app");
    await rename(helper, join(f.root, "updating.app"));

    const info = await f.cli(["device", "run", f.deviceA, "system.info"]);
    expect(JSON.parse(info.stdout.toString())).toMatchObject({
      result: { actions: expect.arrayContaining(["exec"]) },
    });
    expect(f.hostSocket()).toBe(originalSocket);
  },
);

it.skipIf(process.platform === "win32")(
  "restores window-only mode when the helper returns",
  async () => {
    const f = await fixture(true);
    const helper = join(f.root, "Rome Computer Use.app");
    const updating = join(f.root, "updating.app");
    await f.setPermission("computer-use", "off");
    await f.setPermission("computer-use", "on");
    await rename(helper, updating);
    await f.setPermission("execution", "off");

    const limitedSocket = f.hostSocket();
    const limited = await f.cli(["device", "run", f.deviceA, "system.info"]);
    expect(JSON.parse(limited.stdout.toString())).toMatchObject({ result: { actions: [] } });

    await rename(updating, helper);
    await expect
      .poll(() => f.hostSocket() ?? limitedSocket, { timeout: 2_500 })
      .not.toBe(limitedSocket);
    const restored = await f.cli(["device", "run", f.deviceA, "system.info"]);
    const { actions } = JSON.parse(restored.stdout.toString()).result;
    expect(actions).toContain("computer.windows");
    expect(actions).not.toContain("exec");
  },
);

it.skipIf(process.platform === "win32")("preserves legacy off with split permissions", async () => {
  const f = await fixture(true);
  async function request(action: string) {
    const result = await f.cli(["device", "run", f.deviceA, action]);
    return JSON.parse(result.stdout.toString());
  }

  await writePrivateJson(join(f.root, "host-a", "web-config.json"), { executionEnabled: true });
  await f.setPermission("execution", "off");
  expect(await request("system.info")).toMatchObject({ result: { actions: [] } });

  await f.setPermission("execution", "on");
  const executionOnly = (await request("system.info")).result;
  expect(executionOnly.actions).toContain("exec");
  expect(executionOnly.actions).not.toContain("computer.windows");
  expect(executionOnly).toHaveProperty("transferVersion");
  expect(await request("computer.windows")).toMatchObject({
    error: { code: "computer_use_off" },
  });

  await f.setPermission("computer-use", "on");
  await f.setPermission("execution", "off");
  const windowOnly = (await request("system.info")).result;
  expect(windowOnly.actions).toContain("computer.windows");
  expect(windowOnly.actions).not.toContain("exec");
  expect(windowOnly).not.toHaveProperty("transferVersion");
  expect(await request("fs.list")).toMatchObject({
    error: { message: expect.stringContaining("Remote execution is turned off") },
  });
  expect(await request("computer.windows")).toMatchObject({ ok: true });

  await f.setPermission("computer-use", "off");
  expect(await request("system.info")).toMatchObject({ result: { actions: [] } });
});

describe("binary transfers through Gateway frames", () => {
  it("pushes and pulls a multi-chunk file with fs streams and replaces existing files", async () => {
    const f = await fixture();
    const data = randomBytes(2 * 8 * 1024 * 1024 + 12_345);
    // Windows file names cannot contain double quotes.
    const name = process.platform === "win32" ? "src it's $HOME.bin" : `src it's "q" $HOME.bin`;
    await writeFile(join(f.root, name), data);
    const remoteDir = join(f.hosts[f.deviceA], "in dir");
    await mkdir(remoteDir);
    const remote = join(remoteDir, name);
    await writeFile(remote, "existing remote content");

    const push = await f.cli(["cp", name, `${f.deviceA.toUpperCase()}:${remoteDir}/`]);
    expect(push.stderr).toContain("(100%)");
    expect(push.code).toBe(0);
    const digest = createHash("sha256").update(data).digest("hex");
    expect(JSON.parse(push.stdout.toString())).toMatchObject({
      bytes: data.length,
      sha256: digest,
    });
    expect((await readFile(remote)).equals(data)).toBe(true);

    await writeFile(join(f.root, "back.bin"), "existing local content");
    const pull = await f.cli(["cp", `${f.deviceA}:in dir/${name}`, "back.bin"]);
    expect(pull.code).toBe(0);
    expect(JSON.parse(pull.stdout.toString())).toMatchObject({
      bytes: data.length,
      sha256: digest,
    });
    expect((await readFile(join(f.root, "back.bin"))).equals(data)).toBe(true);
    for (const dir of [f.root, remoteDir])
      expect((await readdir(dir)).some((file) => file.endsWith(".rome-part"))).toBe(false);
    expect(f.binaryFrames()).toBeGreaterThan(8);

    const missing = await f.cli(["cp", `${f.deviceA}:missing.bin`, "never.bin"]);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout.toString())).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
    expect((await readdir(f.root)).some((file) => file.startsWith("never.bin"))).toBe(false);

    const between = await f.cli(["cp", `${f.deviceA}:${remote}`, `${f.deviceB}:copy.bin`]);
    expect(between.code).toBe(1);
    expect(between.stderr).toContain("two steps through this computer");
    expect(await readdir(f.hosts[f.deviceB])).toEqual([]);
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "runs exec with raw stdin and stdout through device run --input and --output",
    async () => {
      const f = await fixture();
      const data = Buffer.from(Array.from({ length: 70_000 }, (_, n) => (n * 7) % 256));
      await writeFile(join(f.root, "in.bin"), data);
      const cat = JSON.stringify({ command: "cat" });
      const toFile = await f.cli([
        "device",
        "run",
        f.deviceA,
        "exec",
        "--args",
        cat,
        "--input",
        "in.bin",
        "--output",
        "out.bin",
      ]);
      expect(toFile.code).toBe(0);
      expect(JSON.parse(toFile.stdout.toString())).toEqual({
        type: "response",
        ok: true,
        result: {
          exitCode: 0,
          signal: null,
          stderr: "",
          truncated: { stdout: false, stderr: false },
        },
      });
      expect((await readFile(join(f.root, "out.bin"))).equals(data)).toBe(true);

      const piped = await f.cli(
        ["device", "run", f.deviceA, "exec", "--args", cat, "--input", "-"],
        data,
      );
      expect(piped.code).toBe(0);
      expect(piped.stdout.equals(data)).toBe(true);
      expect(JSON.parse(piped.stderr)).toMatchObject({ ok: true, result: { exitCode: 0 } });

      const failing = await f.cli([
        "device",
        "run",
        f.deviceA,
        "exec",
        "--args",
        JSON.stringify({ command: "sh", args: ["-c", "cat >/dev/null; exit 4"] }),
        "--input",
        "in.bin",
        "--output",
        "out.bin",
      ]);
      expect(failing.code).toBe(1);
      expect(JSON.parse(failing.stdout.toString())).toMatchObject({
        ok: true,
        result: { exitCode: 4 },
      });

      const text = await f.cli(["device", "run", f.deviceA, "exec", "--args", cat]);
      expect(JSON.parse(text.stdout.toString())).toMatchObject({ result: { stdout: "" } });
    },
    60_000,
  );
});
