import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "@rstest/core";
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { node as nodeTracing } from "@opentelemetry/sdk-node";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { createDb, withImmediateTransactions, type DrizzleDb } from "./index.js";

describe("createDb transactions", () => {
  let dir: string;
  let db: DrizzleDb;
  let other: Database.Database;

  // Two connections to one file-backed WAL database, as Rome's main process
  // and an action worker hold. `other` gives up at once on a held lock, so a
  // competing write fails instead of blocking this thread.
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "db-transactions-"));
    const file = join(dir, "rome.db");
    db = createDb({ type: "sqlite", sqlitePath: file });
    db.run(sql`CREATE TABLE notes (id INTEGER PRIMARY KEY)`);
    other = new Database(file, { timeout: 0 });
  });

  afterEach(() => {
    other.close();
    (db as DrizzleDb & { $client: Database.Database }).$client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const count = () => (other.prepare("SELECT count(*) AS n FROM notes").get() as { n: number }).n;

  it("lets a read-then-write transaction commit while another connection tries to write", () => {
    db.transaction((tx) => {
      tx.all(sql`SELECT id FROM notes`);
      expect(() => other.prepare("INSERT INTO notes (id) VALUES (2)").run()).toThrow(
        "database is locked",
      );
      tx.run(sql`INSERT INTO notes (id) VALUES (1)`);
    });

    expect(count()).toBe(1);
  });

  it("keeps a behavior the caller asks for", () => {
    let failure: unknown;
    try {
      db.transaction(
        (tx) => {
          tx.all(sql`SELECT id FROM notes`);
          other.prepare("INSERT INTO notes (id) VALUES (2)").run();
          tx.run(sql`INSERT INTO notes (id) VALUES (1)`);
        },
        { behavior: "deferred" },
      );
    } catch (err) {
      failure = err;
    }

    // Drizzle wraps the driver's error, so the SQLite code is on the cause.
    expect((failure as Error | undefined)?.cause).toMatchObject({ code: "SQLITE_BUSY_SNAPSHOT" });
    expect(count()).toBe(1);
  });
});

describe("slow transaction spans", () => {
  const exporter = new nodeTracing.InMemorySpanExporter();
  const provider = new nodeTracing.NodeTracerProvider({
    spanProcessors: [new nodeTracing.SimpleSpanProcessor(exporter)],
  });
  let dir: string;
  let file: string;
  let client: Database.Database;
  let other: Database.Database;

  beforeAll(() => {
    provider.register();
  });

  afterAll(async () => {
    trace.disable();
    await provider.shutdown();
  });

  beforeEach(() => {
    exporter.reset();
    dir = mkdtempSync(join(tmpdir(), "db-slow-transactions-"));
    file = join(dir, "rome.db");
    client = new Database(file, { timeout: 0 });
    client.pragma("journal_mode = WAL");
    client.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY)");
    other = new Database(file, { timeout: 0 });
  });

  afterEach(() => {
    other.close();
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const transactionSpans = () =>
    exporter.getFinishedSpans().filter((span) => span.name === "db.transaction");

  it("records a transaction that holds the lock past the threshold, with its caller", () => {
    const db = withImmediateTransactions(drizzle(client), { slowTransactionMs: 0 });

    db.transaction((tx) => {
      tx.run(sql`INSERT INTO notes (id) VALUES (1)`);
    });

    const [span] = transactionSpans();
    expect(span?.attributes).toMatchObject({
      "db.system": "sqlite",
      "db.transaction.behavior": "immediate",
    });
    expect(span?.attributes["db.lock.held_ms"]).toBeTypeOf("number");
    expect(String(span?.attributes["code.stacktrace"])).toContain("index.test.ts");
    expect(span?.status.code).not.toBe(SpanStatusCode.ERROR);
  });

  it("names an App Store app by its id, not by its encoded folder name", async () => {
    const appDir = join(dir, "apps", "installed", encodeURIComponent("@handle/slug"), "dist");
    mkdirSync(appDir, { recursive: true });
    const module = join(appDir, "ingest.cjs");
    writeFileSync(module, "module.exports = (db, run) => db.transaction((tx) => run(tx));\n");
    const db = withImmediateTransactions(drizzle(client), { slowTransactionMs: 0 });
    const ingest = createRequire(import.meta.url)(module) as (
      db: DrizzleDb,
      run: (tx: Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0]) => void,
    ) => void;

    ingest(db as unknown as DrizzleDb, (tx) => tx.run(sql`INSERT INTO notes (id) VALUES (1)`));

    expect(transactionSpans()[0]?.attributes["rome.app.id"]).toBe("@handle/slug");
  });

  it("records only the duration of a deferred transaction, which may never hold the lock", () => {
    const db = withImmediateTransactions(drizzle(client), { slowTransactionMs: 0 });

    db.transaction(
      (tx) => {
        tx.all(sql`SELECT id FROM notes`);
      },
      { behavior: "deferred" },
    );

    const [span] = transactionSpans();
    expect(span?.attributes["db.transaction.behavior"]).toBe("deferred");
    expect(span?.attributes["db.transaction.duration_ms"]).toBeTypeOf("number");
    expect(span?.attributes).not.toHaveProperty("db.lock.held_ms");
    expect(span?.attributes).not.toHaveProperty("db.lock.waited_ms");
  });

  it("records nothing for a transaction under the threshold", () => {
    const db = withImmediateTransactions(drizzle(client), { slowTransactionMs: 60_000 });

    db.transaction((tx) => {
      tx.run(sql`INSERT INTO notes (id) VALUES (1)`);
    });

    expect(transactionSpans()).toHaveLength(0);
  });

  it("records a transaction that failed because another connection held the lock", () => {
    const db = withImmediateTransactions(drizzle(client), { slowTransactionMs: 60_000 });
    other.exec("BEGIN IMMEDIATE");

    expect(() =>
      db.transaction((tx) => {
        tx.run(sql`INSERT INTO notes (id) VALUES (1)`);
      }),
    ).toThrow("database is locked");
    other.exec("ROLLBACK");

    const [span] = transactionSpans();
    expect(span?.status).toEqual({ code: SpanStatusCode.ERROR, message: "database is locked" });
    expect(span?.attributes["db.lock.held_ms"]).toBe(0);
  });
});
