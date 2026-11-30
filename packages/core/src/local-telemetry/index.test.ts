import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { createLocalTelemetry, type LocalTelemetry } from "./index.js";
import { LocalTelemetryStore, type LocalLogRow } from "./store.js";

const MB = 1024 * 1024;

function rows(count: number, timestamp: number): LocalLogRow[] {
  return Array.from({ length: count }, () => ({
    timestamp,
    severity: "info",
    body: "x".repeat(2_000),
    component: "test",
    appId: null,
    sessionId: null,
    traceId: null,
    spanId: null,
    process: "main",
    attributes: "{}",
  }));
}

describe("createLocalTelemetry cleanup", () => {
  let dir: string;
  let path: string;
  let telemetry: LocalTelemetry | undefined;

  beforeEach(() => {
    rs.useFakeTimers();
    dir = mkdtempSync(join(tmpdir(), "local-telemetry-index-"));
    path = join(dir, "telemetry.db");
  });

  afterEach(async () => {
    await telemetry?.logProcessor.shutdown();
    await telemetry?.spanProcessor.shutdown();
    telemetry = undefined;
    rs.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  function liveBytes(): number {
    const store = LocalTelemetryStore.open(path);
    try {
      return store.liveBytes();
    } finally {
      store.close();
    }
  }

  function seed(count: number): void {
    const store = LocalTelemetryStore.open(path);
    store.insert(rows(count, Date.now()), []);
    store.close();
  }

  function start(): void {
    telemetry = createLocalTelemetry({
      path,
      processRole: "main",
      retentionDays: 14,
      maxMegabytes: 1,
      slowSpanMs: 1_000,
      prune: true,
      report: () => {},
    });
  }

  it("brings the file under the cap a minute after start, in steps", async () => {
    seed(2_000);
    expect(liveBytes()).toBeGreaterThan(MB);
    start();

    await rs.advanceTimersByTimeAsync(61_000);

    expect(liveBytes()).toBeLessThanOrEqual(MB);
  });

  it("trims a file that grows past the cap at the next size check, before the next full cleanup", async () => {
    start();
    await rs.advanceTimersByTimeAsync(61_000);
    seed(2_000);
    expect(liveBytes()).toBeGreaterThan(MB);

    await rs.advanceTimersByTimeAsync(10 * 60_000);

    expect(liveBytes()).toBeLessThanOrEqual(MB);
  });
});
