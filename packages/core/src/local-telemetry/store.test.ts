import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { LocalTelemetryStore, type LocalLogRow, type LocalSpanRow } from "./store.js";

const DAY_MS = 24 * 60 * 60_000;

function logRow(timestamp: number, overrides: Partial<LocalLogRow> = {}): LocalLogRow {
  return {
    timestamp,
    severity: "error",
    body: "database is locked",
    component: "usage-reporter",
    appId: null,
    sessionId: null,
    traceId: null,
    spanId: null,
    process: "main",
    attributes: "{}",
    ...overrides,
  };
}

function spanRow(startTime: number, overrides: Partial<LocalSpanRow> = {}): LocalSpanRow {
  return {
    startTime,
    durationMs: 90_000,
    name: "action:example-app:execute_job",
    kind: "internal",
    status: "ok",
    statusMessage: null,
    traceId: "t1",
    spanId: "s1",
    parentSpanId: null,
    appId: "example-app",
    sessionId: null,
    process: "worker",
    attributes: "{}",
    events: null,
    ...overrides,
  };
}

describe("LocalTelemetryStore", () => {
  let dir: string;
  let path: string;
  let store: LocalTelemetryStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "local-telemetry-"));
    path = join(dir, "telemetry.db");
    store = LocalTelemetryStore.open(path);
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function read<T>(sql: string): T[] {
    const db = new Database(path, { readonly: true });
    try {
      return db.prepare(sql).all() as T[];
    } finally {
      db.close();
    }
  }

  it("writes logs and spans that a separate read-only connection sees", () => {
    store.insert([logRow(1_000, { appId: "example-app" })], [spanRow(2_000)]);

    expect(read("SELECT timestamp, severity, body, app_id FROM logs")).toEqual([
      { timestamp: 1_000, severity: "error", body: "database is locked", app_id: "example-app" },
    ]);
    expect(read("SELECT name, duration_ms, app_id, process FROM spans")).toEqual([
      {
        name: "action:example-app:execute_job",
        duration_ms: 90_000,
        app_id: "example-app",
        process: "worker",
      },
    ]);
  });

  it("deletes rows older than the retention window and keeps newer ones", () => {
    const now = 30 * DAY_MS;
    store.insert(
      [logRow(now - 20 * DAY_MS), logRow(now - DAY_MS)],
      [spanRow(now - 15 * DAY_MS), spanRow(now - 2 * DAY_MS)],
    );

    const deleted = store.prune({ now, retentionMs: 14 * DAY_MS, maxBytes: 1024 ** 3 });

    expect(deleted).toBe(2);
    expect(read<{ timestamp: number }>("SELECT timestamp FROM logs")).toEqual([
      { timestamp: now - DAY_MS },
    ]);
    expect(read<{ start_time: number }>("SELECT start_time FROM spans")).toEqual([
      { start_time: now - 2 * DAY_MS },
    ]);
  });

  it("deletes the oldest rows until the live data fits the size cap", () => {
    const body = "x".repeat(2_000);
    const rows = Array.from({ length: 2_000 }, (_, i) => logRow(i, { body }));
    store.insert(rows, []);
    const before = store.liveBytes();
    const maxBytes = Math.floor(before / 2);

    store.prune({ now: 2_000, retentionMs: 14 * DAY_MS, maxBytes });

    expect(store.liveBytes()).toBeLessThanOrEqual(maxBytes);
    const remaining = read<{ oldest: number; newest: number }>(
      "SELECT min(timestamp) AS oldest, max(timestamp) AS newest FROM logs",
    )[0];
    expect(remaining.newest).toBe(1_999);
    expect(remaining.oldest).toBeGreaterThan(0);
  });

  it("keeps deleting until the data fits a cap below a tenth of its size", () => {
    const body = "x".repeat(2_000);
    store.insert(
      Array.from({ length: 2_000 }, (_, i) => logRow(i, { body })),
      [],
    );
    const maxBytes = Math.floor(store.liveBytes() / 100);

    store.prune({ now: 2_000, retentionMs: 14 * DAY_MS, maxBytes });

    expect(store.liveBytes()).toBeLessThanOrEqual(maxBytes);
  });

  it("keeps part of the rows that share one timestamp when that fits the cap", () => {
    const body = "x".repeat(2_000);
    store.insert(
      Array.from({ length: 2_000 }, () => logRow(5, { body })),
      [],
    );
    const maxBytes = Math.floor(store.liveBytes() / 2);

    store.prune({ now: 10, retentionMs: 14 * DAY_MS, maxBytes });

    const { n } = read<{ n: number }>("SELECT count(*) AS n FROM logs")[0];
    expect(store.liveBytes()).toBeLessThanOrEqual(maxBytes);
    expect(n).toBeGreaterThan(500);
  });

  it("deletes a bounded amount per step and reports when nothing is left to do", () => {
    store.insert(
      Array.from({ length: 12_000 }, (_, i) => logRow(i)),
      [],
    );

    const limits = { now: 30 * DAY_MS, retentionMs: 14 * DAY_MS, maxBytes: 1024 ** 3 };
    const first = store.pruneStep(limits);
    let rest = 0;
    for (let n = store.pruneStep(limits); n > 0; n = store.pruneStep(limits)) rest += n;

    expect(first).toBe(5_000);
    expect(first + rest).toBe(12_000);
    expect(store.pruneStep(limits)).toBe(0);
  });

  it("recreates the tables when the file holds another schema version", () => {
    store.insert([logRow(1)], []);
    store.close();
    const db = new Database(path);
    db.pragma("user_version = 99");
    db.close();

    store = LocalTelemetryStore.open(path);

    expect(read("SELECT * FROM logs")).toEqual([]);
  });
});
