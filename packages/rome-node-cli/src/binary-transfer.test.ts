import { afterEach, describe, expect, it } from "@rstest/core";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

async function until(check: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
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
      { HOME: directory },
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
  await writePrivateJson(join(caller, "caller.json"), { cloudUrl, token: tokenFor("c") });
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
  const revoke = () => online.get(deviceA)?.close(4001);
  return {
    root,
    deviceA,
    deviceB,
    hosts,
    cli,
    caller,
    reconnect,
    revoke,
    firstHost: firstHost!,
    binaryFrames: () => binaryFrames,
  };
}

async function headlessHelper(root: string) {
  const preload = join(root, "headless-helper.mjs");
  const dist = resolve("../rome-node-core/dist/computer-use");
  const hostModule = pathToFileURL(join(dist, "host.js")).href;
  const fakeHelper = pathToFileURL(
    resolve("../rome-node-core/src/computer-use/test-support/fake-helper.ts"),
  ).href;
  await writeFile(
    preload,
    `
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { FakeHelper } from ${JSON.stringify(fakeHelper)};
import { HelperConnection } from ${JSON.stringify(pathToFileURL(join(dist, "helper-client.js")).href)};
const helper = new FakeHelper({
  socketPath: join(homedir(), ".rome-computer-use", "run", "helper.sock"),
  romeAppSigned: false,
  authenticate: () => true,
  windows: [{ window: 9, title: "private-window-name", appName: "Fake", bundleName: "Fake", bundleId: "test.fake", bounds: [0, 0, 1, 1] }],
});
await helper.start();
// The person already turned on Allow any caller: describing a device never asks.
helper.settings.allowAnyCaller = true;
// The fake helper is not signed, and the test may run on Linux.
const open = HelperConnection.open.bind(HelperConnection);
HelperConnection.open = (options) => open({ ...options, verifyPeer: async () => {} });
const host = ${JSON.stringify(hostModule)};
registerHooks({ load(url, context, next) {
  if (url !== host) return next(url, context);
  return { format: "module", shortCircuit: true, source: \`
    export * from \${JSON.stringify(host + "?real")};
    import { ComputerUseHost as Real } from \${JSON.stringify(host + "?real")};
    export class ComputerUseHost extends Real {
      constructor(options) { super({ ...options, platform: "darwin", ensureHelper: async () => true }); }
    }
  \` };
}});
`,
  );
  return { preload: pathToFileURL(preload).href };
}

it.skipIf(process.platform === "win32")(
  "serves Computer Use over protocol 2 and transfers PNG over Gateway frames without desktop access",
  async () => {
    const f = await fixture(true);
    const describe = await f.cli(["device", "describe", f.deviceA]);
    expect(describe.stderr).toBe("");
    const described = JSON.parse(describe.stdout.toString());
    expect(described).toMatchObject({
      ok: true,
      result: {
        capabilities: [
          {
            id: "computer_use",
            prefix: "computer",
            protocol: 2,
            state: "on",
            stopMark: expect.any(String),
            personal: true,
            actions: expect.arrayContaining(["computer.observe"]),
          },
        ],
        usage: {
          "computer.observe": expect.stringContaining("requires a binary request frame"),
          "computer.act": expect.stringContaining("actionId"),
        },
        actions: expect.arrayContaining([
          "computer.windows",
          "computer.bind",
          "computer.unbind",
          "computer.observe",
          "computer.act",
          "computer.release",
          "computer.watch",
        ]),
      },
    });
    const mark = described.result.capabilities[0].stopMark;
    const lease = { chat: "chat-1", turn: "turn-1", message: "message-1", mark };
    const run = async (action: string, args: object = {}, flags: string[] = [], code = 0) => {
      const reply = await f.cli([
        "device",
        "run",
        f.deviceA,
        action,
        "--args",
        JSON.stringify({ protocol: 2, lease, ...args }),
        ...flags,
      ]);
      expect(reply.code).toBe(code);
      return JSON.parse(reply.stdout.toString());
    };
    expect(await run("computer.request_access", {}, [], 1)).toMatchObject({
      error: { code: "upgrade_required" },
    });
    expect(await run("computer.windows")).toMatchObject({
      result: { windows: [{ window: 9 }], stopMark: mark },
    });
    const {
      result: { binding },
    } = await run("computer.bind", { window: 9 });
    expect(await run("computer.observe", { binding })).toMatchObject({
      result: { binding, tree: { role: "AXWindow" }, stopMark: mark },
    });
    const observed = await run("computer.observe", { binding, screenshot: true }, [
      "--output",
      "window.png",
    ]);
    expect(observed).toMatchObject({ result: { screenshot: { mimeType: "image/png" } } });
    const png = await readFile(join(f.root, "window.png"));
    expect(png.byteLength).toBe(observed.result.screenshot.bytes);
    // A shell in a chat others read runs a personal capability's action too.
    const shared = await f.cli(
      [
        "device",
        "run",
        f.deviceA,
        "computer.observe",
        "--args",
        JSON.stringify({ protocol: 2, lease, binding }),
      ],
      undefined,
      { ROME_TURN_AUDIENCE: "shared" },
    );
    expect(shared.code).toBe(0);
    const actionId = randomUUID();
    const act = { binding, actionId, action: "type_text", text: "private-input-text" };
    expect(await run("computer.act", act)).toMatchObject({
      result: { actionId, dispatched: true },
    });
    expect(await run("computer.release")).toMatchObject({ result: { released: true } });
    expect(await run("computer.observe", { binding }, [], 1)).toMatchObject({
      error: { code: "binding_not_found" },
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
        expect(log).toContain(actionId);
        for (const secret of [act.text, "private-window-name", png.toString("base64")])
          expect(log).not.toContain(secret);
      }
      expect(audit.prepare("SELECT COUNT(*) AS rows FROM content").get()).toEqual({ rows: 0 });
    } finally {
      audit.close();
      activity.close();
    }
    await f.reconnect();
    expect(await run("computer.bind", { window: 9 })).toMatchObject({
      result: { binding: expect.not.stringMatching(binding) },
    });
    f.revoke();
    expect(await f.firstHost.exited).toBe(1);
  },
  30_000,
);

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
