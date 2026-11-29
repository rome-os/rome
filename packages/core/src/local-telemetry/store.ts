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
const PRUNE_CHUNK_ROWS = 1_000;
// SQLite reuses the pages a delete frees, so the file stays near its largest
// size instead of shrinking. This bounds the WAL file the same way.
const JOURNAL_SIZE_LIMIT_BYTES = 16 * 1024 * 1024;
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
      db.pragma("journal_mode = WAL");
      db.pragma(`journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES}`);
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
   * the live data fits `maxBytes`. Returns the number of rows deleted. Runs
   * every step at once: a caller on an event loop runs `pruneStep` instead.
   */
  prune(limits: PruneLimits): number {
    let deleted = 0;
    for (let n = this.pruneStep(limits); n > 0; n = this.pruneStep(limits)) deleted += n;
    return deleted;
  }

  /**
   * Deletes at most 1,000 rows, in one transaction: expired rows first, then
   * the oldest rows while the live data is over `maxBytes`. Returns how many it
   * deleted. 0 means nothing is left to delete. Each call that deletes removes
   * at least one row, so repeated calls always finish.
   */
  pruneStep(limits: PruneLimits): number {
    const cutoff = limits.now - limits.retentionMs;
    for (const table of TABLES) {
      const n = this.deleteOldest(table, PRUNE_CHUNK_ROWS, cutoff);
      if (n > 0) return n;
    }
    if (this.liveBytes() <= limits.maxBytes) return 0;
    const table = this.tableWithOldestRow();
    if (!table) return 0;
    // A tenth of the table per step, so a cap that needs part of the rows
    // keeps the rest instead of losing a whole chunk.
    const rows = (this.db.prepare(`SELECT count(*) AS n FROM ${table.name}`).get() as { n: number })
      .n;
    return this.deleteOldest(table, Math.min(PRUNE_CHUNK_ROWS, Math.max(1, Math.ceil(rows / 10))));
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

  private tableWithOldestRow(): Table | undefined {
    let oldest: { table: Table; time: number } | undefined;
    for (const table of TABLES) {
      const row = this.db
        .prepare(`SELECT ${table.time} AS t FROM ${table.name} ORDER BY ${table.time}, id LIMIT 1`)
        .get() as { t: number } | undefined;
      if (row && (!oldest || row.t < oldest.time)) oldest = { table, time: row.t };
    }
    return oldest?.table;
  }

  /** Deletes up to `count` of the oldest rows, only those before `before` when given. */
  private deleteOldest(table: Table, count: number, before?: number): number {
    const where = before === undefined ? "" : `WHERE ${table.time} < ?`;
    const statement = this.db.prepare(
      `DELETE FROM ${table.name} WHERE id IN (SELECT id FROM ${table.name} ${where} ORDER BY ${table.time}, id LIMIT ${count})`,
    );
    return (before === undefined ? statement.run() : statement.run(before)).changes;
  }
}

interface Table {
  name: "logs" | "spans";
  time: "timestamp" | "start_time";
}

const TABLES: readonly Table[] = [
  { name: "logs", time: "timestamp" },
  { name: "spans", time: "start_time" },
];

function migrate(db: Database.Database): void {
  db.transaction(() => {
    const version = db.pragma("user_version", { simple: true }) as number;
    if (version === SCHEMA_VERSION) return;
    db.exec("DROP TABLE IF EXISTS logs; DROP TABLE IF EXISTS spans;");
    db.exec(SCHEMA);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }).immediate();
}
