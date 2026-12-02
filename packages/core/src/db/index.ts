import { mkdirSync } from "fs";
import { dirname } from "path";
import { drizzle as drizzleSqlite, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import Database from "better-sqlite3";
import pg from "pg";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { getDefaultSqlitePath } from "../paths.js";

export const DEFAULT_SQLITE_PATH = getDefaultSqlitePath();

export interface DatabaseConfig {
  type: "sqlite" | "postgresql";
  sqlitePath?: string;
  postgresConnectionString?: string;
}

// Keep the shared connection minimally typed so app packages can bind their
// own table definitions instead of relying on a global schema barrel.
export type DrizzleDb = BetterSQLite3Database<Record<string, never>>;

// A transaction handle yielded by `db.transaction(...)` — the synchronous
// better-sqlite3 transaction scope. Derived from `DrizzleDb` so it tracks the
// driver.
export type DrizzleTx = Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];

// A synchronous write target: the db itself (autocommit) or a transaction on it.
// A write helper that takes one of these runs standalone OR enlisted in a
// caller's transaction with no change to its body — the terminal grant uses
// this to write the credential, the placeholder connection, and the guardian
// mapping through one `tx`, while the same helpers back the plain async methods
// via `this.db`. `.run()` is the synchronous terminal, so this is better-sqlite3
// only by construction.
export type SqliteExec = Pick<DrizzleDb, "insert" | "update" | "delete">;

/** Whether a transaction is open on `db`'s connection. `drizzle()` attaches
 *  the better-sqlite3 client as `$client`, which `DrizzleDb` does not type. */
export function inTransaction(db: DrizzleDb): boolean {
  return (db as DrizzleDb & { $client: Database.Database }).$client.inTransaction;
}

/**
 * Makes `db.transaction()` open with `BEGIN IMMEDIATE` unless the caller passes
 * another `behavior`, and returns the same `db`. A nested call still opens a
 * savepoint.
 *
 * Rome's main process and each action worker hold their own connection to one
 * WAL database. A deferred transaction that reads before it writes fails at
 * once with "database is locked" when another connection wrote in between:
 * SQLite cannot upgrade its stale read snapshot, and busy_timeout does not
 * apply to that upgrade. An immediate transaction takes the write lock first,
 * so it waits under busy_timeout instead. Its cost is that a read-only
 * transaction also waits for, and holds, the write lock.
 *
 * A transaction that waits for or holds the write lock at least
 * `slowTransactionMs` (1 second by default), or fails because the database is
 * locked, also emits a `db.transaction` span.
 */
export function withImmediateTransactions<TSchema extends Record<string, unknown>>(
  db: BetterSQLite3Database<TSchema>,
  options: { slowTransactionMs?: number } = {},
): BetterSQLite3Database<TSchema> {
  const slowMs = options.slowTransactionMs ?? SLOW_TRANSACTION_MS;
  const begin = db.transaction.bind(db);
  const transactionWithSpans = ((transaction, config) => {
    const behavior = config?.behavior ?? "immediate";
    const startEpochMs = Date.now();
    const startedAt = performance.now();
    let lockedAt: number | undefined;
    let failure: unknown;
    try {
      return begin(
        (tx) => {
          lockedAt = performance.now();
          return transaction(tx);
        },
        { ...config, behavior },
      );
    } catch (err) {
      failure = err;
      throw err;
    } finally {
      recordSlowTransaction({
        behavior,
        startEpochMs,
        startedAt,
        lockedAt,
        endedAt: performance.now(),
        failure,
        slowMs,
        caller: transactionWithSpans,
      });
    }
  }) as typeof db.transaction;
  db.transaction = transactionWithSpans;
  return db;
}

/** A transaction that waits for or holds the write lock this long gets a span. */
const SLOW_TRANSACTION_MS = 1_000;
const STACK_FRAMES = 8;

/**
 * Emits a `db.transaction` span for a transaction that waited for the write
 * lock or held it at least `slowMs` (for a deferred one, that ran that long),
 * or that failed because the database was locked. The span is a child of the active one, such as the action that ran
 * the transaction, and carries the caller's stack: other writers wait while
 * the holder runs, and the stack names the code that held them up.
 */
function recordSlowTransaction(t: {
  behavior: string;
  startEpochMs: number;
  startedAt: number;
  lockedAt: number | undefined;
  endedAt: number;
  failure: unknown;
  slowMs: number;
  /** The wrapper: the stack starts at the frame that called it. */
  caller: (...args: never[]) => unknown;
}): void {
  const durationMs = t.endedAt - t.startedAt;
  const locked = isLockedError(t.failure);
  // An immediate or exclusive transaction holds the write lock from the moment
  // its callback starts. A deferred one may take it later or never, so only
  // its duration means anything.
  const holdsLock = t.behavior !== "deferred";
  const waitedMs = (t.lockedAt ?? t.endedAt) - t.startedAt;
  const heldMs = t.lockedAt === undefined ? 0 : t.endedAt - t.lockedAt;
  const slow = holdsLock ? heldMs >= t.slowMs || waitedMs >= t.slowMs : durationMs >= t.slowMs;
  if (!slow && !locked) return;

  const stack = callerStack(t.caller);
  // Installed apps live in a folder named by the encoded app id.
  const folder = stack.match(/\/apps\/installed\/([^/]+)\//)?.[1];
  const appId = folder === undefined ? undefined : safeDecode(folder);
  const span = trace.getTracer("rome").startSpan("db.transaction", {
    startTime: t.startEpochMs,
    attributes: {
      "db.system": "sqlite",
      "db.transaction.behavior": t.behavior,
      ...(holdsLock
        ? { "db.lock.waited_ms": Math.round(waitedMs), "db.lock.held_ms": Math.round(heldMs) }
        : { "db.transaction.duration_ms": Math.round(durationMs) }),
      "code.stacktrace": stack,
      ...(appId === undefined ? {} : { "rome.app.id": appId }),
    },
  });
  if (locked) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: "database is locked" });
  }
  span.end(t.startEpochMs + (t.endedAt - t.startedAt));
}

/** The frames that called `wrapper`, without a dependency's or Node's own. */
function callerStack(wrapper: (...args: never[]) => unknown): string {
  const holder: { stack?: string } = {};
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 2 * STACK_FRAMES;
  Error.captureStackTrace(holder, wrapper);
  Error.stackTraceLimit = limit;
  return (holder.stack ?? "")
    .split("\n")
    .slice(1)
    .filter((frame) => !/node_modules|node:internal/.test(frame))
    .slice(0, STACK_FRAMES)
    .map((frame) => frame.trim())
    .join("\n");
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

// Drizzle wraps some driver errors, so the SQLite code may be on the cause.
function isLockedError(err: unknown): boolean {
  let e = err;
  for (let depth = 0; e && depth < 5; depth++, e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith("SQLITE_BUSY")) return true;
  }
  return false;
}

export function createDb(config: DatabaseConfig): DrizzleDb {
  if (config.type === "sqlite") {
    const sqlitePath = config.sqlitePath ?? DEFAULT_SQLITE_PATH;
    mkdirSync(dirname(sqlitePath), { recursive: true });
    const sqlite = new Database(sqlitePath);
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
    return withImmediateTransactions(drizzleSqlite(sqlite));
  }

  if (config.type === "postgresql") {
    if (!config.postgresConnectionString) {
      throw new Error("postgresConnectionString is required for PostgreSQL connections");
    }
    const pool = new pg.Pool({
      connectionString: config.postgresConnectionString,
    });
    // Cast: PG drizzle instance is API-compatible at runtime for our use cases.
    // A full dual-dialect setup would require separate schema files per dialect.
    return drizzlePg(pool) as unknown as DrizzleDb;
  }

  throw new Error(`Unsupported database type: ${config.type}`);
}

let dbInstance: DrizzleDb | undefined;

export function getDb(config?: DatabaseConfig): DrizzleDb {
  if (dbInstance) return dbInstance;

  if (!config) {
    const type = (process.env.DATABASE_TYPE as "sqlite" | "postgresql") ?? "sqlite";
    config = {
      type,
      sqlitePath: process.env.SQLITE_PATH ?? DEFAULT_SQLITE_PATH,
      postgresConnectionString: process.env.DB_POSTGRES_URL,
    };
  }

  dbInstance = createDb(config);
  return dbInstance;
}

export function resetDb(): void {
  dbInstance = undefined;
}
