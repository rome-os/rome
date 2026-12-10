import { afterEach, describe, expect, it } from "@rstest/core";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanup.splice(0).reverse()) await clean();
});

async function rpc(socket: WebSocket, action: string, args = {}) {
  const reply = new Promise<unknown>((resolve) =>
    socket.once("message", (data) => resolve(JSON.parse(data.toString()).payload)),
  );
  socket.send(
    JSON.stringify({ id: "rpc", from: "caller", payload: { type: "request", action, args } }),
  );
  return reply;
}

async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for CLI");
    await delay(10);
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
  return `http://127.0.0.1:${address.port}`;
}

async function fixture(options: { pollError?: string; transientStatus?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), "rome-node-connect-"));
  cleanup.push(() =>
    rm(root, { recursive: true, force: true, maxRetries: 5 }).catch((error) => {
      // A stopped daemon can hold observe.db open a little longer, and Windows refuses to remove
      // an open file. A leftover temporary directory is harmless there.
      if (process.platform !== "win32") throw error;
    }),
  );
  const token = `romedev_${"a".repeat(43)}`;
  const deviceCode = "secret-device-code";
  let socket: WebSocket | undefined;
  let gatewayAuthorization: string | undefined;
  const gateway = createServer();
  const sockets = new WebSocketServer({ server: gateway });
  const gatewayUrl = (await listen(gateway)).replace("http:", "ws:");
  cleanup.push(async () => {
    for (const client of sockets.clients) client.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
  });
  sockets.on("connection", (client, request) => {
    gatewayAuthorization = request.headers.authorization;
    socket = client;
  });
  const requests: { path: string; form: Record<string, string>; contentType?: string }[] = [];
  let transientStatus = options.transientStatus;
  let cloudUrl = "";
  const cloud = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk.toString();
    const form = Object.fromEntries(new URLSearchParams(body));
    requests.push({ path: req.url!, form, contentType: req.headers["content-type"] });
    res.setHeader("content-type", "application/json");
    if (req.url === "/oauth2/device_authorization") {
      res.end(
        JSON.stringify({
          device_code: deviceCode,
          user_code: "ABCD-1234",
          verification_uri: `${cloudUrl}/device`,
          verification_uri_complete: `${cloudUrl}/device?user_code=ABCD-1234`,
          expires_in: 60,
          interval: 1,
        }),
      );
    } else if (req.url === "/oauth2/token") {
      if (transientStatus) {
        res
          .writeHead(transientStatus, { "content-type": "text/html" })
          .end("<html>Try later</html>");
        transientStatus = undefined;
      } else if (options.pollError)
        res
          .writeHead(400)
          .end(JSON.stringify({ error: options.pollError, error_description: token }));
      else
        res.end(JSON.stringify({ access_token: token, token_type: "Bearer", device_id: "target" }));
    } else if (req.headers.authorization !== `Bearer ${token}`) res.writeHead(401).end("{}");
    else if (req.url === "/v1/gateway/config") res.end(JSON.stringify({ gatewayUrl }));
    else if (req.url === "/api/account/devices") res.end(JSON.stringify({ items: [] }));
    else res.writeHead(404).end("{}");
  });
  cloudUrl = await listen(cloud);

  function run(args: string[], env: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [resolve("bin/rome-node.js"), ...args], {
      env: {
        ...process.env,
        HOME: root,
        ROME_NODE_COMPUTER_USE_HELPER: join(root, "missing.app"),
        ROME_NODE_CONFIG_DIR: root,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", (data) => {
      output += data;
    });
    child.stderr.on("data", (data) => {
      output += data;
    });
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    cleanup.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    });
    return { child, exited, output: () => output };
  }
  return {
    root,
    token,
    deviceCode,
    cloudUrl,
    requests,
    run,
    socket: () => socket,
    gatewayAuthorization: () => gatewayAuthorization,
  };
}

describe("connect authorization modes", () => {
  it("authorizes with a device code, runs system.info, reuses credentials, and stops on revocation", async () => {
    const f = await fixture();
    const args = ["connect", "--device-code", "--name", "Remote Linux", "--cloud", f.cloudUrl];
    const first = f.run(args);
    await until(() => first.output().includes("Connection: online"));
    expect(first.output()).toContain(`${f.cloudUrl}/device\n`);
    expect(first.output()).toContain("User code: ABCD-1234");
    expect(first.output()).toContain(`${f.cloudUrl}/device?user_code=ABCD-1234`);
    expect(first.output()).toContain("Expires in 60 seconds");
    expect(first.output()).not.toContain("redirect_uri");
    expect(first.output()).not.toContain(f.deviceCode);
    expect(first.output()).not.toContain(f.token);
    expect(f.requests[0]).toMatchObject({
      path: "/oauth2/device_authorization",
      contentType: "application/x-www-form-urlencoded;charset=UTF-8",
      form: {
        client_id: "rome-computer",
        display_name: "Remote Linux",
        platform: platform() === "darwin" ? "macos" : platform() === "win32" ? "windows" : "linux",
      },
    });
    expect(f.requests[1].form).toEqual({
      client_id: "rome-computer",
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: f.deviceCode,
    });
    expect(f.gatewayAuthorization()).toBe(`Bearer ${f.token}`);
    const reply = new Promise<unknown>((resolve) =>
      f.socket()!.once("message", (data) => resolve(JSON.parse(data.toString()))),
    );
    f.socket()!.send(
      JSON.stringify({
        id: "info",
        from: "caller",
        payload: { type: "request", action: "system.info", args: {} },
      }),
    );
    expect(await reply).toMatchObject({
      id: "info",
      to: "caller",
      payload: {
        ok: true,
        result: {
          name: "Remote Linux",
          actions: expect.arrayContaining(["system.info", "exec", "fs.list"]),
        },
      },
    });
    expect(JSON.parse(await readFile(join(f.root, "credential.json"), "utf8"))).toEqual({
      cloudUrl: f.cloudUrl,
      token: f.token,
      deviceId: "target",
      name: "Remote Linux",
    });
    f.socket()!.close(4002);
    expect(await first.exited).toBe(1);

    const second = f.run(args);
    await until(() => second.output().includes("Connection: online"));
    expect(f.requests.filter((r) => r.path === "/oauth2/device_authorization")).toHaveLength(1);
    expect(second.output()).not.toContain("User code:");
    f.socket()!.close(4001);
    expect(await second.exited).toBe(1);
    expect(second.output()).toContain("removed from your account");
    expect(second.output()).not.toContain(f.token);
    await delay(100);
    expect(f.socket()?.readyState).toBe(3);
  }, 10000);

  it("exits on denial without storing or revealing credentials", async () => {
    const f = await fixture({ pollError: "access_denied" });
    const child = f.run(["connect", "--device-code", "--cloud", f.cloudUrl]);
    expect(await child.exited).toBe(1);
    expect(child.output()).toContain("denied");
    expect(child.output()).not.toContain(f.deviceCode);
    expect(child.output()).not.toContain(f.token);
    expect(f.requests[0].form.display_name).toBe(
      hostname()
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .slice(0, 80) || "Computer",
    );
    await expect(readFile(join(f.root, "credential.json"))).rejects.toThrow();
    expect(f.socket()).toBeUndefined();
  });

  it.skipIf(process.platform === "win32").each([
    { name: "Ctrl+C", signal: "SIGINT" },
    // Remote programs run in their own session, so only the shutdown path stops them on hangup.
    { name: "terminal hangup", signal: "SIGHUP" },
  ] as const)("cancels on $name while waiting for approval", async ({ signal }) => {
    const f = await fixture({ pollError: "authorization_pending" });
    const child = f.run(["connect", "--device-code", "--cloud", f.cloudUrl]);
    await until(() => child.output().includes("Waiting for approval"));
    child.child.kill(signal);
    expect(await child.exited).toBe(0);
    expect(f.requests).toHaveLength(1);
    await expect(readFile(join(f.root, "credential.json"))).rejects.toThrow();
  });

  it("keeps the default loopback flow even in an SSH environment", async () => {
    const f = await fixture();
    const child = f.run(["connect", "--cloud", f.cloudUrl], { SSH_CONNECTION: "test" });
    await until(() => child.output().includes("/oauth2/authorize?"));
    const url = new URL(
      child
        .output()
        .split("\n")
        .find((line) => line.startsWith(`${f.cloudUrl}/oauth2/authorize?`))!,
    );
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    const callback = new URL(url.searchParams.get("redirect_uri")!);
    callback.search = new URLSearchParams({
      code: "approved",
      state: url.searchParams.get("state")!,
      iss: f.cloudUrl,
    }).toString();
    expect((await fetch(callback)).status).toBe(200);
    await until(() => child.output().includes("Connection: online"));
    expect(f.requests.some((r) => r.path === "/oauth2/device_authorization")).toBe(false);
    expect(f.requests[0].form.grant_type).toBe("authorization_code");
    f.socket()!.close(4001);
    await child.exited;
  });

  it.each([429, 503])("recovers from HTTP %s during device-code polling", async (status) => {
    const f = await fixture({ transientStatus: status });
    const child = f.run(["connect", "--device-code", "--cloud", f.cloudUrl]);
    await until(() => child.output().includes("Connection: online"));
    expect(f.requests.filter((r) => r.path === "/oauth2/device_authorization")).toHaveLength(1);
    expect(f.requests.filter((r) => r.path === "/oauth2/token")).toHaveLength(2);
    expect(child.output().match(/User code:/g)).toHaveLength(1);
    expect(child.output()).not.toContain("rejected");
    expect(child.output()).not.toContain(f.deviceCode);
    expect(child.output()).not.toContain(f.token);
    f.socket()!.close(4001);
    expect(await child.exited).toBe(1);
  }, 10000);

  it("documents the flag offline and rejects it on other commands", async () => {
    const f = await fixture();
    const help = f.run(["help", "connect"]);
    expect(await help.exited).toBe(0);
    expect(help.output()).toContain("--device-code");
    for (const args of [["auth"], ["device"], ["daemon", "status"], ["watch"]]) {
      const child = f.run([...args, "--device-code"]);
      expect(await child.exited).toBe(1);
      expect(child.output()).toContain("--device-code is only supported by rome-node connect");
    }
    expect(f.requests).toHaveLength(0);
  });

  it("keeps a retained identity limited and explains how to repair corrupt config", async () => {
    const f = await fixture();
    await writeFile(
      join(f.root, "credential.json"),
      JSON.stringify({
        cloudUrl: f.cloudUrl,
        token: f.token,
        deviceId: "target",
        name: "Saved",
      }),
    );
    await writeFile(join(f.root, "web-config.json"), "{");
    const host = f.run(["connect", "--cloud", f.cloudUrl]);
    await until(() => host.output().includes("Connection: online"));
    expect(host.output()).toMatch(/web-config\.json.*(?:repair|fix)/i);
    expect(host.output()).toContain("limited mode");
    expect(await rpc(f.socket()!, "system.info")).toMatchObject({
      result: { actions: [], computerUse: false },
    });
    expect(f.requests.some((r) => r.path.startsWith("/oauth2"))).toBe(false);
  });

  it("switches a running standalone host off and on with the execution command", async () => {
    const f = await fixture();
    const path = join(f.root, "web-config.json");
    const fields = { name: "Saved", autoConnect: false, extra: 42, executionGeneration: "old" };
    await writeFile(path, JSON.stringify(fields));
    const host = f.run(["connect", "--device-code", "--cloud", f.cloudUrl]);
    await until(() => host.output().includes("Connection: online"));
    const initial = f.socket();
    expect(await f.run(["execution", "off"]).exited).toBe(0);
    await until(() => f.socket() !== initial && f.socket()?.readyState === 1);
    expect(await rpc(f.socket()!, "system.info")).toMatchObject({ result: { actions: [] } });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      ...fields,
      executionEnabled: false,
    });
    const limited = f.socket();
    expect(await f.run(["execution", "on"]).exited).toBe(0);
    await until(() => f.socket() !== limited && f.socket()?.readyState === 1);
    expect(await rpc(f.socket()!, "system.info")).toMatchObject({
      result: { actions: expect.arrayContaining(["exec"]) },
    });
    const saved = JSON.parse(await readFile(path, "utf8"));
    expect(saved).toEqual({
      ...fields,
      executionEnabled: true,
      executionGeneration: expect.any(String),
    });
    expect(saved.executionGeneration).not.toBe("old");
    expect(await f.run(["execution", "on"]).exited).toBe(0);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(saved);
  });

  it.each(["on", "off"])("repairs a corrupt config with execution %s", async (value) => {
    const f = await fixture();
    const path = join(f.root, "web-config.json");
    for (const contents of ["{", '{"executionEnabled":1,"name":"Saved","extra":42}']) {
      await writeFile(path, contents);
      const status = f.run(["execution"]);
      expect(await status.exited).toBe(0);
      expect(status.output()).toMatch(/off.*web-config\.json/i);
      expect(await readFile(path, "utf8")).toBe(contents);
      expect(await f.run(["execution", value]).exited).toBe(0);
      const saved = JSON.parse(await readFile(path, "utf8"));
      expect(saved.executionEnabled).toBe(value === "on");
      if (value === "on") expect(saved.executionGeneration).toEqual(expect.any(String));
      if (contents !== "{") expect(saved).toMatchObject({ name: "Saved", extra: 42 });
      const repaired = f.run(["execution"]);
      expect(await repaired.exited).toBe(0);
      expect(repaired.output().trim()).toBe(`Remote execution is ${value}.`);
    }
  });

  it("revokes saved Computer Use while the helper is missing", async () => {
    const f = await fixture();
    const path = join(f.root, "web-config.json");
    await writeFile(path, JSON.stringify({ executionEnabled: true, computerUseEnabled: true }));

    const off = f.run(["computer-use", "off"]);
    expect(await off.exited).toBe(0);
    expect(off.output()).toContain("Computer Use is off.");
    expect(await f.run(["computer-use", "on"]).exited).toBe(1);
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({
      executionEnabled: true,
      computerUseEnabled: false,
    });
  });

  it("documents the execution command and rejects invalid arguments without writing", async () => {
    const f = await fixture();
    for (const args of [["help"], ["execution", "--help"], ["help", "execution"]]) {
      const help = f.run(args);
      expect(await help.exited).toBe(0);
      expect(help.output()).toContain("execution [on|off]");
    }
    for (const args of [
      ["execution", "yes"],
      ["execution", "on", "off"],
    ]) {
      const invalid = f.run(args);
      expect(await invalid.exited).toBe(1);
      expect(invalid.output()).toContain("execution [on|off]");
    }
    await expect(readFile(join(f.root, "web-config.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("stops active work and follows atomic device switch changes without a Web controller", async () => {
    const f = await fixture();
    const host = f.run(["connect", "--device-code", "--cloud", f.cloudUrl]);
    await until(() => host.output().includes("Connection: online"));
    const first = f.socket()!;
    const pidFile = join(f.root, "child.pid");
    first.send(
      JSON.stringify({
        id: "child",
        from: "caller",
        payload: {
          type: "request",
          action: "exec",
          args: {
            command: process.execPath,
            args: [
              "-e",
              "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 30000)",
              pidFile,
            ],
          },
        },
      }),
    );
    let pid = 0;
    try {
      await until(async () => !!(pid = Number(await readFile(pidFile, "utf8").catch(() => ""))));
      const setEnabled = async (enabled: boolean) => {
        const tmp = join(f.root, "next.json");
        await writeFile(tmp, JSON.stringify({ executionEnabled: enabled }));
        await rename(tmp, join(f.root, "web-config.json"));
      };
      await setEnabled(false);
      await until(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      });
      pid = 0;
      await until(() => f.socket() !== first && f.socket()?.readyState === 1);
      expect(await rpc(f.socket()!, "system.info")).toMatchObject({
        result: { actions: [], computerUse: false },
      });
      for (const action of ["exec", "computer.windows"]) {
        expect(await rpc(f.socket()!, action)).toMatchObject({
          ok: false,
          error: { code: "computer_use_off" },
        });
      }
      const limited = f.socket();
      await setEnabled(true);
      await until(() => f.socket() !== limited && f.socket()?.readyState === 1);
      expect(
        await rpc(f.socket()!, "exec", { command: process.execPath, args: ["--version"] }),
      ).toMatchObject({ ok: true });
    } finally {
      if (pid) {
        try {
          process.kill(pid);
        } catch {}
      }
    }
  }, 15000);

  it("connects in limited mode when web-config.json disables remote execution", async () => {
    const f = await fixture();
    await writeFile(
      join(f.root, "web-config.json"),
      JSON.stringify({ executionEnabled: false }),
      "utf8",
    );
    const child = f.run([
      "connect",
      "--device-code",
      "--name",
      "Limited Container",
      "--cloud",
      f.cloudUrl,
    ]);
    await until(() => child.output().includes("Connection: online"));
    expect(child.output()).toContain("limited mode");

    const infoReply = new Promise<unknown>((resolve) =>
      f.socket()!.once("message", (data) => resolve(JSON.parse(data.toString()))),
    );
    f.socket()!.send(
      JSON.stringify({
        id: "info",
        from: "caller",
        payload: { type: "request", action: "system.info", args: {} },
      }),
    );
    expect(await infoReply).toMatchObject({
      id: "info",
      to: "caller",
      payload: {
        ok: true,
        result: { name: "Limited Container", computerUse: false, actions: [] },
      },
    });

    const execReply = new Promise<unknown>((resolve) =>
      f.socket()!.once("message", (data) => resolve(JSON.parse(data.toString()))),
    );
    f.socket()!.send(
      JSON.stringify({
        id: "exec-1",
        from: "caller",
        payload: { type: "request", action: "exec", args: { command: "echo", args: ["hi"] } },
      }),
    );
    expect(await execReply).toMatchObject({
      id: "exec-1",
      to: "caller",
      payload: {
        ok: false,
        error: { code: "computer_use_off" },
      },
    });

    f.socket()!.close(4001);
    expect(await child.exited).toBe(1);
  }, 10000);
});
