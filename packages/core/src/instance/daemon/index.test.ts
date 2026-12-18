import { EventEmitter } from "node:events";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { context, propagation, trace } from "@opentelemetry/api";
import { isTracingSuppressed } from "@opentelemetry/core";
import { node as nodeTracing } from "@opentelemetry/sdk-node";

const spawnMock = rs.fn();

rs.mock("node:child_process", () => ({
  spawn: spawnMock,
}));

class MockChildProcess extends EventEmitter {
  pid: number;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(_signal?: NodeJS.Signals): boolean {
    queueMicrotask(() => {
      this.emit("exit", 0, null);
    });
    return true;
  }
}

describe("HealthCheckDaemon", () => {
  const originalFetch = globalThis.fetch;
  const originalDockerAppCodeMode = process.env.ROME_DOCKER_APP_CODE_MODE;

  beforeEach(() => {
    rs.clearAllMocks();
    process.env.ROME_DOCKER_APP_CODE_MODE = "source";
    let nextPid = 100;
    spawnMock.mockImplementation(() => new MockChildProcess(nextPid++));
  });

  afterEach(() => {
    if (originalDockerAppCodeMode === undefined) {
      delete process.env.ROME_DOCKER_APP_CODE_MODE;
    } else {
      process.env.ROME_DOCKER_APP_CODE_MODE = originalDockerAppCodeMode;
    }
    rs.restoreAllMocks();
  });

  it.each([
    "probe",
    "retry delay",
  ])("interrupts a scheduled %s before stopping Rome", async (phase) => {
    const { HealthCheckDaemon } = await import("./index.js");
    const { HostFilesystemManager } = await import("./host-filesystem.js");
    rs.spyOn(HostFilesystemManager.prototype, "restore").mockResolvedValue(undefined);
    let calls = 0;
    rs.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      if (++calls !== 2) return new Response("ok");
      if (phase === "retry delay") return new Response(null, { status: 503 });
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response("ok")), 1200);
        init.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("cancelled"));
          },
          { once: true },
        );
      });
    });
    const daemon = new HealthCheckDaemon({
      appDir: "/tmp/rome",
      healthCheckIntervalMs: 10,
      healthRetryDelayMs: 1200,
      healthTimeoutMs: 60000,
      actionHost: "127.0.0.1",
      actionPort: 0,
      romePort: 4141,
    });
    const child = new MockChildProcess(120);
    const kill = rs.spyOn(child, "kill");
    spawnMock.mockImplementationOnce(() => child);
    await daemon.start();
    await rs.waitFor(() => expect(calls).toBe(2));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const start = Date.now();
    await daemon.stop();
    expect(Date.now() - start).toBeLessThan(700);
    expect(kill.mock.calls).toEqual([["SIGTERM"]]);
    expect(calls).toBe(2);
  });

  it("lets Rome finish a 30 second event drain before escalating to SIGKILL", async () => {
    const { HealthCheckDaemon } = await import("./index.js");
    const { HostFilesystemManager } = await import("./host-filesystem.js");
    rs.spyOn(HostFilesystemManager.prototype, "restore").mockResolvedValue(undefined);
    rs.stubGlobal(
      "fetch",
      rs.fn(async () => new Response("ok")),
    );
    const child = new MockChildProcess(120);
    spawnMock.mockImplementationOnce(() => child);
    const daemon = new HealthCheckDaemon({
      appDir: "/tmp/rome",
      healthCheckIntervalMs: 60000,
      healthRetryDelayMs: 100,
      healthTimeoutMs: 1000,
      actionHost: "127.0.0.1",
      actionPort: 0,
      romePort: 4141,
    });
    await daemon.start();
    const clock = rs.spyOn(Date, "now");
    const start = Date.now();
    const kill = rs.spyOn(child, "kill").mockImplementation((signal) => {
      if (signal === "SIGTERM") {
        setTimeout(() => clock.mockReturnValue(start + 30_001), 10);
        setTimeout(() => child.emit("exit", 0, null), 150);
      } else queueMicrotask(() => child.emit("exit", 0, null));
      return true;
    });
    await daemon.stop();
    expect(kill.mock.calls).toEqual([["SIGTERM"]]);
  });

  it("restarts rome and resumes the session after the new process becomes healthy", async () => {
    const fetchMock = rs.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url.endsWith("/api/health")) {
        return new Response(JSON.stringify({ status: "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.endsWith("/api/chat/send")) {
        expect(init?.method).toBe("POST");
        expect(init?.body).toBe(
          JSON.stringify({
            threadId: "sess-1",
            text: "Rome reloaded.",
          }),
        );
        return new Response("", {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }

      return originalFetch(input, init);
    });
    rs.stubGlobal("fetch", fetchMock);

    const { HealthCheckDaemon } = await import("./index.js");
    const { HostFilesystemManager } = await import("./host-filesystem.js");
    rs.spyOn(HostFilesystemManager.prototype, "restore").mockResolvedValue(undefined);

    const daemon = new HealthCheckDaemon({
      appDir: "/tmp/rome",
      healthCheckIntervalMs: 60_000,
      healthRetryDelayMs: 100,
      healthTimeoutMs: 1_000,
      actionHost: "127.0.0.1",
      actionPort: 0,
      romePort: 4141,
    });

    await daemon.start();

    try {
      const result = await (
        daemon as never as {
          enqueueAction: (request: { action: "restart_rome"; threadId: string }) => Promise<{
            ok: boolean;
            action: string;
          }>;
        }
      ).enqueueAction({ action: "restart_rome", threadId: "sess-1" });

      expect(result.ok).toBe(true);
      expect(result.action).toBe("restart_rome");
      expect(spawnMock).toHaveBeenCalledTimes(2);
      expect(spawnMock).toHaveBeenNthCalledWith(
        1,
        "node",
        ["--import", "tsx", "packages/core/src/index.ts"],
        expect.objectContaining({
          cwd: "/tmp/rome",
        }),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        "http://127.0.0.1:4141/api/chat/send",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            threadId: "sess-1",
            text: "Rome reloaded.",
          }),
        }),
      );
    } finally {
      await daemon.stop();
    }
  });

  it("starts the compiled core entrypoint when compiled Docker mode is enabled", async () => {
    process.env.ROME_DOCKER_APP_CODE_MODE = "compiled";
    rs.stubGlobal(
      "fetch",
      rs.fn(async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })),
    );

    const { HealthCheckDaemon } = await import("./index.js");
    const { HostFilesystemManager } = await import("./host-filesystem.js");
    rs.spyOn(HostFilesystemManager.prototype, "restore").mockResolvedValue(undefined);

    const daemon = new HealthCheckDaemon({
      appDir: "/tmp/rome",
      healthCheckIntervalMs: 60_000,
      healthRetryDelayMs: 100,
      healthTimeoutMs: 1_000,
      actionHost: "127.0.0.1",
      actionPort: 0,
      romePort: 4141,
    });

    await daemon.start();

    try {
      expect(spawnMock).toHaveBeenCalledWith(
        "node",
        ["packages/core/dist/index.js"],
        expect.objectContaining({
          cwd: "/tmp/rome",
        }),
      );
    } finally {
      await daemon.stop();
    }
  });

  it("reports the spawn before Rome is healthy and sees its first healthy answer within a second", async () => {
    const events: string[] = [];
    let refusals = 3;
    rs.stubGlobal(
      "fetch",
      rs.fn(async () => {
        if (refusals > 0) {
          refusals -= 1;
          events.push("refused");
          throw new TypeError("fetch failed: connect ECONNREFUSED 127.0.0.1:4141");
        }
        events.push("healthy");
        return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
      }),
    );

    const { HealthCheckDaemon } = await import("./index.js");
    const { HostFilesystemManager } = await import("./host-filesystem.js");
    rs.spyOn(HostFilesystemManager.prototype, "restore").mockResolvedValue(undefined);

    const daemon = new HealthCheckDaemon({
      appDir: "/tmp/rome",
      healthCheckIntervalMs: 60_000,
      healthRetryDelayMs: 100,
      healthTimeoutMs: 1_000,
      actionHost: "127.0.0.1",
      actionPort: 0,
      romePort: 4141,
    });

    const startedAt = Date.now();
    await daemon.start({
      onRomeSpawned: () => {
        events.push(spawnMock.mock.calls.length === 1 ? "spawned" : "not spawned");
      },
    });
    const elapsedMs = Date.now() - startedAt;

    try {
      expect(events).toEqual(["spawned", "refused", "refused", "refused", "healthy"]);
      // Three refusals cost three polls. A 2 s poll would take 6 s.
      expect(elapsedMs).toBeLessThan(1_500);
    } finally {
      await daemon.stop();
    }
  });

  describe("health probe tracing", () => {
    // Registers a real context manager, so a suppressed context survives the
    // awaits between the caller and fetch.
    const provider = new nodeTracing.NodeTracerProvider();

    beforeAll(() => {
      provider.register();
    });

    afterAll(async () => {
      context.disable();
      propagation.disable();
      trace.disable();
      await provider.shutdown();
    });

    it("probes the starting server untraced and steady-state health traced", async () => {
      const probes: boolean[] = [];
      let refuseNext = true;
      rs.stubGlobal(
        "fetch",
        rs.fn(async () => {
          probes.push(isTracingSuppressed(context.active()));
          if (refuseNext) {
            refuseNext = false;
            throw new TypeError("fetch failed: connect ECONNREFUSED 127.0.0.1:4141");
          }
          return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
        }),
      );

      const { HealthCheckDaemon } = await import("./index.js");
      const { HostFilesystemManager } = await import("./host-filesystem.js");
      rs.spyOn(HostFilesystemManager.prototype, "restore").mockResolvedValue(undefined);

      const daemon = new HealthCheckDaemon({
        appDir: "/tmp/rome",
        healthCheckIntervalMs: 60_000,
        healthRetryDelayMs: 100,
        healthTimeoutMs: 1_000,
        actionHost: "127.0.0.1",
        actionPort: 0,
        romePort: 4141,
      });

      await daemon.start();
      try {
        expect(probes).toEqual([true, true]);

        probes.length = 0;
        await (daemon as never as { runHealthChecks: () => Promise<void> }).runHealthChecks();
        expect(probes).toEqual([false]);
      } finally {
        await daemon.stop();
      }
    });
  });
});
