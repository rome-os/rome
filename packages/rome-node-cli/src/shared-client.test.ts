import { afterEach, describe, expect, it } from "@rstest/core";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WebSocketServer } from "ws";
import {
  createNodeClient,
  createNodeConfig,
  stopDaemon,
  type ConnectionEvent,
} from "@rome-os/node-core/client";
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

async function fixture(
  dropReply = false,
  reply?: (action: string, args: Record<string, unknown>) => unknown,
  /** `instance: false` saves the token unmarked, as a person or an older rome-node does. */
  caller: { instance?: boolean; role?: "owner" | "visitor" } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "rome-node-shared-"));
  cleanup.push(() =>
    rm(root, { recursive: true, force: true, maxRetries: 5 }).catch((error) => {
      // A stopped daemon can hold observe.db open a little longer, and Windows refuses to remove
      // an open file. A leftover temporary directory is harmless there.
      if (process.platform !== "win32") throw error;
    }),
  );
  const token = `romedev_${"a".repeat(43)}`;
  const gateway = createServer();
  const sockets = new WebSocketServer({ server: gateway });
  let connections = 0;
  let requests = 0;
  const actions: string[] = [];
  sockets.on("connection", (socket, request) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      socket.close(4001);
      return;
    }
    connections++;
    socket.on("message", (data) => {
      requests++;
      const request = JSON.parse(data.toString());
      actions.push(request.payload.action);
      if (dropReply) {
        socket.close(4001);
        return;
      }
      socket.send(
        JSON.stringify({
          id: request.id,
          from: request.to,
          payload: reply?.(request.payload.action, request.payload.args) ?? {
            type: "response",
            ok: true,
            result: { action: request.payload.action, args: request.payload.args },
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
  });
  const address = gateway.address();
  if (!address || typeof address === "string") throw new Error("Missing Gateway address");
  const instanceToken = "romeinst_test";
  const cloud = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/instance/whoami") {
      if (req.headers.authorization === `Bearer ${instanceToken}`)
        res.end(JSON.stringify({ instanceId: "inst-1" }));
      else res.writeHead(401).end("{}");
    } else if (req.headers.authorization !== `Bearer ${token}`) res.writeHead(401).end("{}");
    else if (req.url === "/v1/instances")
      res.end(JSON.stringify({ items: [{ id: "inst-1", role: caller.role ?? "owner" }] }));
    else if (req.url === "/v1/gateway/config")
      res.end(JSON.stringify({ gatewayUrl: `ws://127.0.0.1:${address.port}` }));
    else res.end(JSON.stringify({ items: [{ id: "target" }] }));
  });
  await new Promise<void>((resolve) => cloud.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => cloud.close(() => resolve())));
  const cloudAddress = cloud.address();
  if (!cloudAddress || typeof cloudAddress === "string") throw new Error("Missing Cloud address");
  const port = await freePort();
  const config = createNodeConfig({ directory: root, port });
  await writePrivateJson(join(root, "caller.json"), {
    cloudUrl: `http://127.0.0.1:${cloudAddress.port}`,
    token,
    ...(caller.instance !== false && { instance: true }),
  });
  cleanup.push(() => stopDaemon(config));

  function run(args: string[], env: NodeJS.ProcessEnv = {}) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(process.execPath, args, {
          env: {
            ...process.env,
            HOME: root,
            ROME_NODE_COMPUTER_USE_HELPER: join(root, "missing.app"),
            ROME_NODE_CONFIG_DIR: root,
            ROME_NODE_DAEMON_PORT: String(port),
            ...env,
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (data) => {
          stdout += data;
        });
        child.stderr.on("data", (data) => {
          stderr += data;
        });
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error("Client timed out"));
        }, 20000);
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          resolve({ code, stdout, stderr });
        });
      },
    );
  }
  const cli = (...args: string[]) => run([resolve("bin/rome-node.js"), ...args]);
  /** Runs the CLI as an instance does, with its instance token in the environment. */
  const instanceCli = (...args: string[]) =>
    run([resolve("bin/rome-node.js"), ...args], { ROME_INSTANCE_TOKEN: instanceToken });
  const api = (body: string) =>
    run([
      "--input-type=module",
      "-e",
      `
    import { createNodeClient, nodeConfigFromEnvironment } from '@rome-os/node-core/client';
    const client = createNodeClient(nodeConfigFromEnvironment(process.env));
    ${body}
    client.disconnect();
  `,
    ]);
  function watch() {
    const events: ConnectionEvent[] = [];
    const child = spawn(process.execPath, [resolve("bin/rome-node.js"), "watch"], {
      env: {
        ...process.env,
        HOME: root,
        ROME_NODE_COMPUTER_USE_HELPER: join(root, "missing.app"),
        ROME_NODE_CONFIG_DIR: root,
        ROME_NODE_DAEMON_PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let buffer = "";
    child.stdout.on("data", (data) => {
      buffer += data.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      events.push(...lines.map((line) => JSON.parse(line)));
    });
    const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
    cleanup.push(async () => {
      child.kill();
      await exited;
    });
    return { events, child, exited };
  }
  return {
    config,
    root,
    token,
    cli,
    instanceCli,
    api,
    watch,
    connections: () => connections,
    requests: () => requests,
    actions: () => actions,
  };
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 8000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Condition timed out");
    await delay(10);
  }
}

describe("CLI and JavaScript clients sharing one caller daemon", () => {
  it("runs window calls through the CLI and preserves structured refusals", async () => {
    const details = { missing: ["screen_recording"], guideOpened: true };
    const windows = { type: "response", ok: true, result: { windows: [] } };
    const refusal = {
      type: "response",
      ok: false,
      error: { code: "needs_system_permission", message: "needs_system_permission", details },
    };
    const f = await fixture(false, (action) => {
      if (action === "computer.windows") return windows;
      if (action === "computer.bind") return refusal;
      if (action === "computer.observe")
        return {
          type: "response",
          ok: false,
          error: { code: "unsupported_version", message: "legacy" },
        };
    });
    const listed = await f.cli("device", "run", "target", "computer.windows");
    expect(listed.code).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual(windows);
    const bound = await f.cli(
      "device",
      "run",
      "target",
      "computer.bind",
      "--args",
      JSON.stringify({ window: 1 }),
    );
    const older = await f.cli("device", "run", "target", "computer.observe");
    expect(older.code).toBe(1);
    expect(JSON.parse(older.stdout).error).toMatchObject({
      code: "unsupported_version",
      kind: "unavailable",
      details: { code: "unsupported_version" },
      message: expect.stringContaining("Update"),
    });
    expect(bound.code).toBe(1);
    expect(JSON.parse(bound.stdout)).toEqual({
      type: "response",
      ok: false,
      error: {
        code: refusal.error.code,
        kind: "unavailable",
        details: { ...details, code: refusal.error.code },
        message: expect.stringMatching(/Screen Recording.*continue in chat/),
      },
    });
  }, 30000);

  it("starts from the JS API without a CLI entrypoint, shares one Gateway connection, and survives client exit", async () => {
    const f = await fixture();
    const client = createNodeClient(f.config);
    expect(await client.getConnectionStatus()).toBeNull();
    const first = await f.api(`
      console.log(JSON.stringify(await client.describe('target')));
      console.log(JSON.stringify(await client.getConnectionStatus()));
    `);
    expect(first.code).toBe(0);
    const [description, initialStatus] = first.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(description).toMatchObject({ ok: true, result: { action: "system.info" } });
    expect(initialStatus).toMatchObject({ protocolVersion: 4, connection: "online" });
    const responses = await Promise.all([
      f.cli("device", "run", "target", "exec", "--args", '{"command":"from-cli"}'),
      f.api(
        `console.log(JSON.stringify(await client.run('target', 'exec', { command: 'from-api' })));`,
      ),
      f.cli("device"),
    ]);
    for (const response of responses) expect(response.code).toBe(0);
    expect(JSON.parse(responses[0].stdout)).toMatchObject({
      result: { args: { command: "from-cli" } },
    });
    expect(JSON.parse(responses[1].stdout)).toMatchObject({
      result: { args: { command: "from-api" } },
    });
    expect(await client.getConnectionStatus()).toEqual(initialStatus);
    expect(f.connections()).toBe(1);
    expect(f.requests()).toBe(3);
    client.disconnect();
    expect((await f.cli("device", "describe", "target")).code).toBe(0);
    expect(f.connections()).toBe(1);
  }, 30000);

  it("arbitrates simultaneous CLI and JS startup without replacing the winning daemon", async () => {
    const f = await fixture();
    const results = await Promise.all([
      f.cli("device", "describe", "target"),
      f.api(`console.log(JSON.stringify(await client.describe('target')));`),
      f.api(`console.log(JSON.stringify(await client.describe('target')));`),
    ]);
    for (const result of results) {
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true });
    }
    expect(f.connections()).toBe(1);
    expect(f.requests()).toBe(3);
  }, 30000);

  it("pushes snapshots to CLI and API observers while requests run, and restores them after daemon replacement", async () => {
    const f = await fixture();
    await f.cli("daemon", "start");
    const client = createNodeClient(f.config);
    cleanup.push(async () => client.disconnect());
    const events: ConnectionEvent[] = [];
    const unsubscribe = await client.subscribe("connection", (event) => events.push(event));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ transport: "connected", daemon: { connection: "stopped" } });
    const pid = events[0]!.daemon!.pid;
    const watcher = f.watch();
    await until(() => watcher.events.length > 0);
    const responses = await Promise.all([
      client.run("target", "exec", { client: "api" }),
      f.cli("device", "run", "target", "exec", "--args", '{"client":"cli"}'),
    ]);
    expect(responses[0]).toMatchObject({ ok: true, result: { args: { client: "api" } } });
    expect(JSON.parse(responses[1].stdout)).toMatchObject({
      ok: true,
      result: { args: { client: "cli" } },
    });
    await until(() => watcher.events.some((event) => event.daemon?.connection === "online"));
    expect(events.map((event) => event.daemon?.connection)).toEqual([
      "stopped",
      "connecting",
      "online",
    ]);
    expect(watcher.events.map((event) => event.daemon?.connection)).toEqual([
      "stopped",
      "connecting",
      "online",
    ]);
    expect(f.connections()).toBe(1);
    process.kill(pid, "SIGKILL");
    await until(
      () =>
        events.at(-1)?.transport === "disconnected" &&
        watcher.events.at(-1)?.transport === "disconnected",
    );
    expect(events.at(-1)!.daemon).toBeNull();
    await f.cli("daemon", "start");
    await until(
      () =>
        events.at(-1)?.transport === "connected" &&
        watcher.events.at(-1)?.transport === "connected",
    );
    expect(events.at(-1)!.daemon).toMatchObject({ connection: "stopped" });
    expect(events.at(-1)!.daemon!.pid).not.toBe(pid);
    expect(f.requests()).toBe(2);
    const unsubscribeCount = events.length;
    await unsubscribe();
    expect((await f.cli("device", "describe", "target")).code).toBe(0);
    await until(() => watcher.events.at(-1)?.daemon?.connection === "online");
    expect(events).toHaveLength(unsubscribeCount);
    expect(f.connections()).toBe(2);
    watcher.child.kill("SIGINT");
    if (process.platform !== "win32") expect(await watcher.exited).toBe(0);
    expect(await client.getConnectionStatus()).toMatchObject({ connection: "online" });
  }, 30000);

  it("does not let a subscribed observer restart an explicitly stopped daemon", async () => {
    const f = await fixture();
    await f.cli("daemon", "start");
    const client = createNodeClient(f.config);
    cleanup.push(async () => client.disconnect());
    const events: ConnectionEvent[] = [];
    await client.subscribe("connection", (event) => events.push(event));
    await stopDaemon(f.config);
    await until(() => events.at(-1)?.transport === "disconnected");
    await delay(1000);
    expect(await client.getConnectionStatus()).toBeNull();
    expect(JSON.parse((await f.cli("daemon", "status")).stdout)).toEqual({ running: false });
    expect(f.connections()).toBe(0);
  });

  it("reads device reachability over the shared daemon without replacing the CLI Gateway connection", async () => {
    const f = await fixture();
    expect((await f.cli("device", "describe", "target")).code).toBe(0);
    const status = await f.api(`console.log(JSON.stringify(await client.getDevicesStatus()));`);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      connection: "online",
      devices: [{ id: "target", status: "connected" }],
    });
    expect(f.connections()).toBe(1);
    expect(f.requests()).toBe(2);
  });

  it("keeps device status polling passive before startup and after an explicit stop", async () => {
    const f = await fixture();
    const client = createNodeClient(f.config);
    cleanup.push(async () => client.disconnect());
    expect(await client.getDevicesStatus()).toBeNull();
    const initial = await f.api(`console.log(JSON.stringify(await client.getDevicesStatus()));`);
    expect(initial.code, initial.stderr).toBe(0);
    expect(JSON.parse(initial.stdout)).toBeNull();
    expect(JSON.parse((await f.cli("daemon", "status")).stdout)).toEqual({ running: false });
    expect(f.connections()).toBe(0);

    expect((await f.cli("daemon", "start")).code).toBe(0);
    expect(await client.getDevicesStatus()).toMatchObject({ connection: "online" });
    expect(f.connections()).toBe(1);
    await stopDaemon(f.config);
    expect(await client.getConnectionStatus()).toBeNull();
    for (let poll = 0; poll < 3; poll++) expect(await client.getDevicesStatus()).toBeNull();
    const afterStop = await f.api(`console.log(JSON.stringify(await client.getDevicesStatus()));`);
    expect(afterStop.code, afterStop.stderr).toBe(0);
    expect(JSON.parse(afterStop.stdout)).toBeNull();
    expect(JSON.parse((await f.cli("daemon", "status")).stdout)).toEqual({ running: false });
    expect(f.connections()).toBe(1);

    expect((await f.cli("device", "describe", "target")).code).toBe(0);
    expect(await client.getDevicesStatus()).toMatchObject({
      connection: "online",
      devices: [{ id: "target", status: "connected" }],
    });
    expect(f.connections()).toBe(2);
  }, 30000);

  const info = {
    type: "response",
    ok: true,
    result: {
      name: "Mac",
      actions: ["system.info", "exec", "computer.windows", "computer.bind"],
      usage: { "computer.windows": "{application?}", "computer.bind": "{window}" },
      capabilities: [{ id: "computer_use", state: "on" }],
      transferVersion: 1,
    },
  };
  const deviceInfo = (action: string) => (action === "system.info" ? info : undefined);
  const describeAndRun = `
    console.log(JSON.stringify(await client.describe('target')));
    console.log(JSON.stringify(await client.run('target', 'computer.windows')));
  `;
  // The Gateway stand-in answers only JSON, so only a refused binary call can run here.
  const refusedBinary = `
    const binary = await client.runBinary('7c9e6679-7425-40de-944b-e07fc1f90ae7', 'computer.observe', { session: 's1', screenshot: true });
    console.log(JSON.stringify(binary.response));
  `;
  const lines = (stdout: string) =>
    stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

  it("keeps window operations from a personal caller in the daemon for the JS client and the CLI", async () => {
    const f = await fixture(false, deviceInfo, { instance: false });
    const api = await f.api(describeAndRun + refusedBinary);
    expect(api.code, api.stderr).toBe(0);
    const [described, run, binary] = lines(api.stdout);
    expect(described).toEqual({
      ...info,
      result: {
        name: "Mac",
        actions: ["system.info", "exec"],
        capabilities: [],
        transferVersion: 1,
      },
    });
    for (const refusal of [run, binary])
      expect(refusal).toMatchObject({
        ok: false,
        error: {
          code: "computer_use_local_caller",
          kind: "unavailable",
          message: expect.stringContaining("auth --server"),
        },
      });
    const cli = await f.cli("device", "describe", "target");
    expect(cli.code).toBe(0);
    expect(JSON.parse(cli.stdout)).toEqual(described);
    expect(f.actions()).toEqual(["system.info", "system.info"]);
  }, 30000);

  it("offers window operations to an instance caller and sends them to the device", async () => {
    const f = await fixture(false, deviceInfo);
    const api = await f.api(describeAndRun);
    expect(api.code, api.stderr).toBe(0);
    const [described, run] = lines(api.stdout);
    expect(described).toEqual(info);
    expect(run).toMatchObject({ ok: true, result: { action: "computer.windows" } });
    expect(f.actions()).toEqual(["system.info", "computer.windows"]);
  }, 30000);

  it("marks an older instance caller from the CLI and lets the running daemon accept it", async () => {
    const f = await fixture(false, deviceInfo, { instance: false });
    const saved = JSON.parse(await readFile(join(f.root, "caller.json"), "utf8"));
    const before = await f.api(describeAndRun);
    expect(lines(before.stdout)[1]).toMatchObject({ error: { code: "computer_use_local_caller" } });
    const daemon = JSON.parse((await f.cli("daemon", "status")).stdout);
    expect(daemon).toMatchObject({ running: true });
    const refused = await f.cli("device", "run", "target", "computer.windows");
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stderr).error).toMatchObject({
      code: "computer_use_local_caller",
      message: expect.stringContaining("ROME_INSTANCE_TOKEN"),
    });
    const migrated = await f.instanceCli("device", "run", "target", "computer.windows");
    expect(migrated.code, migrated.stderr).toBe(0);
    expect(JSON.parse(migrated.stdout)).toMatchObject({
      ok: true,
      result: { action: "computer.windows" },
    });
    expect(JSON.parse(await readFile(join(f.root, "caller.json"), "utf8"))).toEqual({
      ...saved,
      instance: true,
    });
    expect(JSON.parse((await f.cli("daemon", "status")).stdout)).toEqual(daemon);
    const after = await f.api(describeAndRun);
    expect(lines(after.stdout)).toEqual([info, expect.objectContaining({ ok: true })]);
    expect(f.actions()).toEqual([
      "system.info",
      "computer.windows",
      "system.info",
      "computer.windows",
    ]);
  }, 30000);

  it("keeps refusing a personal token that the instance's owner does not hold", async () => {
    const f = await fixture(false, deviceInfo, { instance: false, role: "visitor" });
    const saved = await readFile(join(f.root, "caller.json"), "utf8");
    const result = await f.instanceCli("device", "run", "target", "computer.windows");
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr).error).toMatchObject({ code: "computer_use_local_caller" });
    expect(await readFile(join(f.root, "caller.json"), "utf8")).toBe(saved);
    expect(f.actions()).toEqual([]);
  }, 30000);

  it("returns unknown_outcome without replay when Gateway drops the response", async () => {
    const f = await fixture(true);
    const response = await f.api(
      `console.log(JSON.stringify(await client.run('target', 'exec', { command: 'side-effect' })));`,
    );
    expect(response.code).toBe(0);
    expect(JSON.parse(response.stdout)).toMatchObject({
      ok: false,
      error: { code: "unknown_outcome" },
    });
    expect(f.requests()).toBe(1);
  }, 30000);
});
