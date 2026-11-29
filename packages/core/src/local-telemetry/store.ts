// The SQLite file that holds the local copy of telemetry. Pipeline and
// retention: docs/architecture/observability.md#local-copy. Tables and example
// queries: docs/observability/schema.md#local-copy.

import Database from "better-sqlite3";

/** The file is a cache of telemetry, so a build with another version recreates its tables. */
const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE logs (
  id INTEGER PRIMARY KEY,
  timestamp INTEGER NOT NULL,
  severity TEXT NOT NULL,
  body TEXT NOT NULL,
  component TEXT,
  app_id TEXT,
  session_id TEXT,
  trace_id TEXT,
  span_id TEXT,
  process TEXT NOT NULL,
  attributes TEXT NOT NULL
);
CREATE INDEX logs_timestamp ON logs (timestamp);
CREATE INDEX logs_severity_timestamp ON logs (severity, timestamp);
CREATE TABLE spans (
  id INTEGER PRIMARY KEY,
  start_time INTEGER NOT NULL,
  duration_ms REAL NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  status_message TEXT,
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  parent_span_id TEXT,
  app_id TEXT,
  session_id TEXT,
  process TEXT NOT NULL,
  attributes TEXT NOT NULL,
  events TEXT
);
CREATE INDEX spans_start_time ON spans (start_time);
CREATE INDEX spans_duration ON spans (duration_ms);
`;

/** One log record. Times are milliseconds since the epoch; `attributes` is a JSON object. */
export interface LocalLogRow {
  timestamp: number;
  severity: string;
  body: string;
  component: string | null;
  appId: string | null;
  sessionId: string | null;
  traceId: string | null;
  spanId: string | null;
  process: string;
  attributes: string;
}

/** One span. `events` is a JSON array of its exception events, or null when it has none. */
export interface LocalSpanRow {
  startTime: number;
  durationMs: number;
  name: string;
  kind: string;
  status: "ok" | "error" | "unset";
  statusMessage: string | null;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  appId: string | null;
  sessionId: string | null;
  process: string;
  attributes: string;
  events: string | null;
}

export interface PruneLimits {
  now: number;
  retentionMs: number;
  maxBytes: number;
}

// Each delete runs in its own short transaction, so a writer in another
// process waits at most one chunk behind a prune.
const PRUNE_CHUNK_ROWS = 5_000;
const MAX_SIZE_PASSES = 20;
const OPEN_BUSY_TIMEOUT_MS = 5_000;
const WRITE_BUSY_TIMEOUT_MS = 100;

/**
 * The local telemetry file. Several processes open it at once: each holds its
 * own connection and writes in batches. Writes give up after `busyTimeoutMs`
 * and throw SQLITE_BUSY, so a caller on an event loop never waits longer.
 */
export class LocalTelemetryStore {
  private readonly insertLog: Database.Statement;
  private readonly insertSpan: Database.Statement;

  private constructor(private readonly db: Database.Database) {
    this.insertLog = db.prepare(
      `INSERT INTO logs (timestamp, severity, body, component, app_id, session_id, trace_id, span_id, process, attributes)
       VALUES (@timestamp, @severity, @body, @component, @appId, @sessionId, @traceId, @spanId, @process, @attributes)`,
    );
    this.insertSpan = db.prepare(
      `INSERT INTO spans (start_time, duration_ms, name, kind, status, status_message, trace_id, span_id, parent_span_id, app_id, session_id, process, attributes, events)
       VALUES (@startTime, @durationMs, @name, @kind, @status, @statusMessage, @traceId, @spanId, @parentSpanId, @appId, @sessionId, @process, @attributes, @events)`,
    );
  }

  /** Opens the file, creating it and its tables when missing. Throws when the file cannot be opened. */
  static open(path: string, options: { busyTimeoutMs?: number } = {}): LocalTelemetryStore {
    // Processes that start together race to create the tables, so opening
    // waits longer than a write does.
    const db = new Database(path, { timeout: OPEN_BUSY_TIMEOUT_MS });
    try {
      // auto_vacuum takes effect only before the first table exists. It lets a
      // prune hand freed pages back to the file system.
      db.pragma("auto_vacuum = INCREMENTAL");
      db.pragma("journal_mode = WAL");
      db.pragma("synchronous = NORMAL");
      migrate(db);
      db.pragma(`busy_timeout = ${options.busyTimeoutMs ?? WRITE_BUSY_TIMEOUT_MS}`);
      return new LocalTelemetryStore(db);
    } catch (err) {
      db.close();
      throw err;
    }
  }

  /** Writes both batches in one transaction: all rows land or none do. */
  insert(logs: readonly LocalLogRow[], spans: readonly LocalSpanRow[]): void {
    if (logs.length === 0 && spans.length === 0) return;
    this.db
      .transaction(() => {
        for (const row of logs) this.insertLog.run(row);
        for (const row of spans) this.insertSpan.run(row);
      })
      .immediate();
  }

  /**
   * Deletes rows older than the retention window, then the oldest rows until
   * the live data fits `maxBytes`. Returns the number of rows deleted.
   */
  prune(limits: PruneLimits): number {
    const cutoff = limits.now - limits.retentionMs;
    let deleted =
      this.deleteInChunks("logs", "timestamp < ?", [cutoff]) +
      this.deleteInChunks("spans", "start_time < ?", [cutoff]);

    for (let pass = 0; pass < MAX_SIZE_PASSES && this.liveBytes() > limits.maxBytes; pass++) {
      const removed =
        this.deleteOldestTenth("logs", "timestamp") + this.deleteOldestTenth("spans", "start_time");
      if (removed === 0) break;
      deleted += removed;
    }

    if (deleted > 0) this.db.pragma("incremental_vacuum");
    return deleted;
  }

  /** Bytes the rows and indexes occupy, not counting free pages. */
  liveBytes(): number {
    const pageSize = this.db.pragma("page_size", { simple: true }) as number;
    const pageCount = this.db.pragma("page_count", { simple: true }) as number;
    const freePages = this.db.pragma("freelist_count", { simple: true }) as number;
    return (pageCount - freePages) * pageSize;
  }

  close(): void {
    this.db.close();
  }

  private deleteOldestTenth(table: "logs" | "spans", timeColumn: string): number {
    const { count } = this.db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as {
      count: number;
    };
    if (count === 0) return 0;
    const target = Math.max(1, Math.ceil(count / 10));
    const boundary = this.db
      .prepare(`SELECT ${timeColumn} AS t FROM ${table} ORDER BY ${timeColumn} LIMIT 1 OFFSET ?`)
      .get(target - 1) as { t: number };
    return this.deleteInChunks(table, `${timeColumn} <= ?`, [boundary.t]);
  }

  private deleteInChunks(table: "logs" | "spans", where: string, params: unknown[]): number {
    const statement = this.db.prepare(
      `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE ${where} LIMIT ${PRUNE_CHUNK_ROWS})`,
    );
    let total = 0;
    for (;;) {
      const { changes } = statement.run(...params);
      total += changes;
      if (changes < PRUNE_CHUNK_ROWS) return total;
    }
  }
}

function migrate(db: Database.Database): void {
  db.transaction(() => {
    const version = db.pragma("user_version", { simple: true }) as number;
    if (version === SCHEMA_VERSION) return;
    db.exec("DROP TABLE IF EXISTS logs; DROP TABLE IF EXISTS spans;");
    db.exec(SCHEMA);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }).immediate();
}
