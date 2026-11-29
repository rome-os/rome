// Runs one read-only SQL query against the local telemetry file, for the
// system:read_telemetry tool. Tables: docs/observability/schema.md#local-copy.

import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

/**
 * Attributes that hold what a person wrote or a model was given, such as an
 * inbound message's `text`. A query sees them as "[hidden]" unless it asks
 * for text.
 */
export const TEXT_ATTRIBUTES = ["text", "promptPreview", "input", "output", "html", "subject"];

export interface TelemetryQuery {
  sql: string;
  limit: number;
  includeText: boolean;
  timeoutMs: number;
  /** A result whose JSON passes this many characters stops at the row before. */
  maxChars: number;
}

export interface TelemetryQueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  /** True when rows were left out by `limit` or `maxChars`. */
  truncated: boolean;
}

/** A query the caller can fix: not a single read, invalid SQL, or too slow. */
export class TelemetryQueryError extends Error {}

// Runs in a worker thread, so a slow query cannot hold up the main process's
// event loop, and the thread can be stopped at the timeout. It loads the
// driver by the path the parent resolved, since the bundled build has no
// module file of its own to start the worker from.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const Database = require(workerData.driver);
const { path, sql, limit, includeText, textAttributes } = workerData;
try {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  if (!includeText) {
    db.function("rome_hide_text", { deterministic: true }, (json) => {
      if (typeof json !== "string") return json;
      try {
        const value = JSON.parse(json);
        for (const key of textAttributes) if (key in value) value[key] = "[hidden]";
        return JSON.stringify(value);
      } catch {
        return json;
      }
    });
    // An unqualified name finds a temp view before a table in main, so a
    // query of logs or spans reads these.
    db.exec(
      "CREATE TEMP VIEW logs AS SELECT id, timestamp, severity, body, component, app_id, session_id, trace_id, span_id, process, rome_hide_text(attributes) AS attributes FROM main.logs;" +
      "CREATE TEMP VIEW spans AS SELECT id, start_time, duration_ms, name, kind, status, status_message, trace_id, span_id, parent_span_id, app_id, session_id, process, rome_hide_text(attributes) AS attributes, events FROM main.spans;"
    );
  }
  const statement = db.prepare(sql);
  if (!statement.reader) {
    parentPort.postMessage({ ok: false, fixable: true, error: "Only a query that returns rows can run, such as SELECT or WITH." });
  } else {
    const columns = statement.columns().map((column) => column.name);
    const rows = [];
    let truncated = false;
    for (const row of statement.raw(true).iterate()) {
      if (rows.length === limit) { truncated = true; break; }
      rows.push(row);
    }
    parentPort.postMessage({ ok: true, columns, rows, truncated });
  }
  db.close();
} catch (err) {
  const code = err && err.code;
  parentPort.postMessage({
    ok: false,
    fixable: code === "SQLITE_ERROR" || code === "SQLITE_RANGE" || err instanceof RangeError || err instanceof TypeError,
    missing: code === "SQLITE_CANTOPEN" || /does not exist/.test(String(err && err.message)),
    error: String((err && err.message) || err),
  });
}
`;

type WorkerReply =
  | { ok: true; columns: string[]; rows: unknown[][]; truncated: boolean }
  | { ok: false; fixable: boolean; missing?: boolean; error: string };

/** The telemetry file does not exist: the copy is off or has not written yet. */
export class TelemetryFileMissingError extends Error {}

/**
 * Runs `query.sql` against the file at `path` on a read-only connection, in a
 * worker thread stopped after `timeoutMs`. Throws TelemetryQueryError for a
 * query the caller can fix, TelemetryFileMissingError when the file is absent,
 * and Error for anything else.
 */
export function queryLocalTelemetry(
  path: string,
  query: TelemetryQuery,
): Promise<TelemetryQueryResult> {
  const driver = createRequire(import.meta.url).resolve("better-sqlite3");
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      driver,
      path,
      sql: query.sql,
      limit: query.limit,
      includeText: query.includeText,
      textAttributes: TEXT_ATTRIBUTES,
    },
  });

  return new Promise<TelemetryQueryResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(
        new TelemetryQueryError(
          `The query ran past ${query.timeoutMs / 1000} s and was stopped. Narrow it with a time filter on timestamp or start_time.`,
        ),
      );
    }, query.timeoutMs);

    worker.once("message", (reply: WorkerReply) => {
      clearTimeout(timer);
      void worker.terminate();
      if (!reply.ok) {
        if (reply.missing) reject(new TelemetryFileMissingError(reply.error));
        else if (reply.fixable) reject(new TelemetryQueryError(reply.error));
        else reject(new Error(reply.error));
        return;
      }
      resolve(toResult(reply.columns, reply.rows, reply.truncated, query.maxChars));
    });
    worker.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function toResult(
  columns: string[],
  rawRows: unknown[][],
  truncated: boolean,
  maxChars: number,
): TelemetryQueryResult {
  const rows: Record<string, unknown>[] = [];
  let chars = 0;
  for (const raw of rawRows) {
    const row = Object.fromEntries(columns.map((column, i) => [column, raw[i]]));
    chars += JSON.stringify(row).length;
    if (chars > maxChars) return { columns, rows, truncated: true };
    rows.push(row);
  }
  return { columns, rows, truncated };
}
