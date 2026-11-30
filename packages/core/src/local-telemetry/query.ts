// Runs one read-only SQL query against the local telemetry file, for the
// system:read_telemetry tool. Tables: docs/observability/schema.md#local-copy.

import { spawn } from "node:child_process";
import { createRequire } from "node:module";

export interface TelemetryQuery {
  sql: string;
  limit: number;
  timeoutMs: number;
  /** Rows stop before the one that takes the result's JSON past this many characters. */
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

/** The telemetry file does not exist: the copy is off or has not written yet. */
export class TelemetryFileMissingError extends Error {}

// Runs in its own process, which the parent kills at the timeout: a thread
// cannot stop SQLite while it runs native code. It builds the result within
// the row and character budget, so only what is returned crosses to Rome. It
// loads the driver by the path the parent resolved, since the bundled build
// has no module file of its own to start the process from.
const CHILD_SOURCE = `
process.once("message", ({ driver, path, sql, limit, maxChars }) => {
  let reply;
  try {
    const Database = require(driver);
    const db = new Database(path, { readonly: true, fileMustExist: true });
    const statement = db.prepare(sql);
    if (!statement.reader) {
      reply = { ok: false, fixable: true, error: "Only a query that returns rows can run, such as SELECT or WITH." };
    } else {
      const columns = statement.columns().map((column) => column.name);
      const rows = [];
      let chars = 2;
      let truncated = false;
      for (const raw of statement.raw(true).iterate()) {
        if (rows.length === limit) { truncated = true; break; }
        const row = Object.fromEntries(columns.map((column, i) => [column, raw[i]]));
        chars += JSON.stringify(row).length + 1;
        if (chars > maxChars) { truncated = true; break; }
        rows.push(row);
      }
      reply = { ok: true, columns, rows, truncated };
    }
    db.close();
  } catch (err) {
    const code = err && err.code;
    if (code === "SQLITE_READONLY") {
      process.send({ ok: false, fixable: true, error: "Only a query that reads can run: this one writes." }, () => process.exit(0));
      return;
    }
    reply = {
      ok: false,
      fixable: code === "SQLITE_ERROR" || code === "SQLITE_RANGE" || err instanceof RangeError || err instanceof TypeError,
      missing: code === "SQLITE_CANTOPEN" || /does not exist/.test(String(err && err.message)),
      error: String((err && err.message) || err),
    };
  }
  process.send(reply, () => process.exit(0));
});
`;

type ChildReply =
  | { ok: true; columns: string[]; rows: Record<string, unknown>[]; truncated: boolean }
  | { ok: false; fixable: boolean; missing?: boolean; error: string };

/** Lets a caller see the query process, such as a test that checks it exited. */
export interface QueryProcessHooks {
  onSpawn?: (pid: number | undefined) => void;
}

/**
 * Runs `query.sql` against the file at `path` on a read-only connection, in a
 * child process killed after `timeoutMs`. Throws TelemetryQueryError for a
 * query the caller can fix, TelemetryFileMissingError when the file is absent,
 * and Error for anything else.
 */
export function queryLocalTelemetry(
  path: string,
  query: TelemetryQuery,
  hooks: QueryProcessHooks = {},
): Promise<TelemetryQueryResult> {
  const driver = createRequire(import.meta.url).resolve("better-sqlite3");
  // ELECTRON_RUN_AS_NODE lets an Electron host's binary run the script as
  // Node. Plain Node ignores it.
  const child = spawn(process.execPath, ["-e", CHILD_SOURCE], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  hooks.onSpawn?.(child.pid);
  // A query still running when Rome exits would outlive it.
  const killOnExit = () => child.kill("SIGKILL");
  process.once("exit", killOnExit);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString()).slice(-2_000);
  });

  return new Promise<TelemetryQueryResult>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.removeListener("exit", killOnExit);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle(() =>
        reject(
          new TelemetryQueryError(
            `The query ran past ${query.timeoutMs / 1000} s and was stopped. Narrow it with a time filter on timestamp or start_time.`,
          ),
        ),
      );
    }, query.timeoutMs);

    child.once("message", (reply: ChildReply) =>
      settle(() => {
        if (reply.ok) {
          resolve({ columns: reply.columns, rows: reply.rows, truncated: reply.truncated });
        } else if (reply.missing) {
          reject(new TelemetryFileMissingError(reply.error));
        } else if (reply.fixable) {
          reject(new TelemetryQueryError(reply.error));
        } else {
          reject(new Error(reply.error));
        }
      }),
    );
    child.once("error", (err) => settle(() => reject(err)));
    child.once("exit", (code, signal) =>
      settle(() =>
        reject(
          new Error(`The query process exited (${signal ?? code}) without an answer. ${stderr}`),
        ),
      ),
    );
    child.send({
      driver,
      path,
      sql: query.sql,
      limit: query.limit,
      maxChars: query.maxChars,
    });
  });
}
