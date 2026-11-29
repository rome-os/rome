import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { callTool } from "../apps/actions/agent-tool-contract.js";
import { readTelemetry } from "./agent-tools.js";
import { queryLocalTelemetry, TelemetryQueryError } from "./query.js";
import { LocalTelemetryStore, type LocalLogRow } from "./store.js";

function logRow(timestamp: number, overrides: Partial<LocalLogRow> = {}): LocalLogRow {
  return {
    timestamp,
    severity: "info",
    body: "channel message received",
    component: "channels",
    appId: null,
    sessionId: null,
    traceId: null,
    spanId: null,
    process: "main",
    attributes: JSON.stringify({ channel: "telegram", text: "my code is 1234" }),
    ...overrides,
  };
}

describe("system:read_telemetry", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "read-telemetry-"));
    path = join(dir, "telemetry.db");
    const store = LocalTelemetryStore.open(path);
    store.insert(
      [
        logRow(1_000),
        logRow(2_000, {
          severity: "error",
          body: "usage report pass failed",
          component: "usage-reporter",
          attributes: JSON.stringify({ error: "database is locked" }),
        }),
      ],
      [],
    );
    store.close();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const read = (input: Record<string, unknown>) =>
    callTool(readTelemetry, { telemetryPath: path }, input);

  it("answers a query with its rows and columns", async () => {
    const result = await read({
      sql: "SELECT severity, component, attributes ->> '$.error' AS error FROM logs WHERE severity = 'error'",
    });

    expect(result).toEqual({
      status: "ok",
      data: {
        columns: ["severity", "component", "error"],
        rows: [{ severity: "error", component: "usage-reporter", error: "database is locked" }],
        truncated: false,
      },
    });
  });

  it("hides what a person wrote unless the query asks for text", async () => {
    const sql =
      "SELECT attributes ->> '$.text' AS text, attributes ->> '$.channel' AS channel FROM logs WHERE timestamp = 1000";

    const hidden = await read({ sql });
    const shown = await read({ sql, includeText: true });

    expect(hidden).toMatchObject({ data: { rows: [{ text: "[hidden]", channel: "telegram" }] } });
    expect(shown).toMatchObject({
      data: { rows: [{ text: "my code is 1234", channel: "telegram" }] },
    });
  });

  it("refuses a statement that changes the file and leaves the rows", async () => {
    const result = await read({ sql: "DELETE FROM main.logs" });

    expect(result).toMatchObject({ status: "error" });
    const db = new Database(path, { readonly: true });
    expect(db.prepare("SELECT count(*) AS n FROM logs").get()).toEqual({ n: 2 });
    db.close();
  });

  it("refuses more than one statement", async () => {
    const result = await read({ sql: "SELECT 1; SELECT 2" });

    expect(result).toMatchObject({ status: "error" });
  });

  it("stops at the row limit and says so", async () => {
    const result = await read({ sql: "SELECT timestamp FROM logs ORDER BY timestamp", limit: 1 });

    expect(result).toMatchObject({ data: { rows: [{ timestamp: 1_000 }], truncated: true } });
  });

  it("says the copy is missing when the file does not exist", async () => {
    const result = await callTool(
      readTelemetry,
      { telemetryPath: join(dir, "absent.db") },
      { sql: "SELECT 1" },
    );

    expect(result).toMatchObject({ status: "error" });
    expect(JSON.stringify(result)).toContain("LOCAL_TELEMETRY_ENABLED");
  });

  it("stops a query that runs past the timeout", async () => {
    const endless =
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n";

    await expect(
      queryLocalTelemetry(path, {
        sql: endless,
        limit: 10,
        includeText: false,
        timeoutMs: 200,
        maxChars: 10_000,
      }),
    ).rejects.toBeInstanceOf(TelemetryQueryError);
  });
});
