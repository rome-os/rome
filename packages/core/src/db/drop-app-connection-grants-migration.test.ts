import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "@rstest/core";

const migrationPath = (name: string) =>
  resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle/system", name);
const DROP_GRANTS = readFileSync(migrationPath("0179_drop_app_connection_grants.sql"), "utf8");

function run(sqlite: Database.Database, migration: string): void {
  for (const statement of migration.split("--> statement-breakpoint")) sqlite.exec(statement);
}

describe("drop app connection grants migration", () => {
  it("fails waiting calls and starts their retention window at the migration", () => {
    const sqlite = new Database(":memory:");
    const eightDaysAgo = Math.floor(Date.now() / 1000) - 8 * 24 * 60 * 60;
    sqlite.exec(`
      CREATE TABLE app_connection_access (id text PRIMARY KEY);
      CREATE TABLE app_connection_audit (id text PRIMARY KEY);
      CREATE TABLE app_connection_invocations (
        id text PRIMARY KEY, status text NOT NULL, error_code text, input text,
        access_revision integer NOT NULL DEFAULT 0, updated_at integer NOT NULL
      );
      INSERT INTO app_connection_invocations (id, status, error_code, input, updated_at) VALUES
        ('pending', 'pending_approval', NULL, '{}', ${eightDaysAgo}),
        ('rejected', 'rejected', 'access_denied', NULL, ${eightDaysAgo}),
        ('done', 'succeeded', NULL, NULL, ${eightDaysAgo});
    `);
    const before = Math.floor(Date.now() / 1000);

    run(sqlite, DROP_GRANTS);

    const rows = sqlite
      .prepare("SELECT id, status, error_code, input, updated_at FROM app_connection_invocations")
      .all() as Array<{ id: string; status: string; updated_at: number }>;
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    expect(byId.pending).toMatchObject({
      status: "failed",
      error_code: "capability_unavailable",
      input: null,
    });
    expect(byId.pending.updated_at).toBeGreaterThanOrEqual(before);
    expect(byId.rejected).toMatchObject({ status: "failed", updated_at: eightDaysAgo });
    expect(byId.done).toMatchObject({ status: "succeeded", updated_at: eightDaysAgo });
    const columns = sqlite.prepare("PRAGMA table_info(app_connection_invocations)").all() as Array<{
      name: string;
    }>;
    expect(columns.map((column) => column.name)).not.toContain("access_revision");
    expect(
      sqlite.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'app_connection_a%'").all(),
    ).toEqual([]);
  });
});
