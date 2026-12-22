import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "@rstest/core";
import { MAIL_TOPICS_SETTING_KEY } from "../source-records/collector.js";

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle/system");

/** The migration that removes the mail collector routines, found by what it does. */
function removalMigration(): string {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  const matches = journal.entries
    .map((entry) => readFileSync(join(MIGRATIONS_DIR, `${entry.tag}.sql`), "utf8"))
    .filter((sql) => sql.includes("DELETE FROM `routines` WHERE `key` LIKE 'source-collector:%'"));
  expect(matches, "exactly one migration should remove the collector routines").toHaveLength(1);
  return matches[0]!;
}

function migrate(sqlite: Database.Database): void {
  for (const statement of removalMigration().split("--> statement-breakpoint")) {
    if (statement.trim()) sqlite.exec(statement);
  }
}

function database(routines: [id: string, key: string | null, eventName: string][]) {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(`
    CREATE TABLE settings (key text PRIMARY KEY NOT NULL, value text NOT NULL, updated_at integer NOT NULL);
    CREATE TABLE routines (id text PRIMARY KEY NOT NULL, key text UNIQUE, "trigger" text NOT NULL);
    CREATE TABLE routine_runs (
      id text PRIMARY KEY NOT NULL,
      routine_id text NOT NULL,
      FOREIGN KEY (routine_id) REFERENCES routines(id)
    );
  `);
  const routine = sqlite.prepare('INSERT INTO routines (id, key, "trigger") VALUES (?, ?, ?)');
  const run = sqlite.prepare("INSERT INTO routine_runs (id, routine_id) VALUES (?, ?)");
  for (const [id, key, eventName] of routines) {
    routine.run(id, key, JSON.stringify({ type: "event-bus", eventName }));
    run.run(`${id}-run`, id);
  }
  return sqlite;
}

const all = (sqlite: Database.Database, sql: string) => sqlite.prepare(sql).all();

describe("mail collector routine removal migration", () => {
  it("keeps the collectors' event types, then deletes them and their runs, and nothing else", () => {
    const sqlite = database([
      ["gmail", "source-collector:google", "provider:event:google.gmail_new_message"],
      ["outlook", "source-collector:microsoft", "provider:event:microsoft.outlook_new_message"],
      ["follow", "concierge-follow:github:acme/widgets:push", "provider:event:github.push"],
      ["mine", null, "order.created"],
    ]);
    try {
      migrate(sqlite);
      expect(all(sqlite, "SELECT id FROM routines ORDER BY id")).toEqual([
        { id: "follow" },
        { id: "mine" },
      ]);
      expect(all(sqlite, "SELECT id FROM routine_runs ORDER BY id")).toEqual([
        { id: "follow-run" },
        { id: "mine-run" },
      ]);
      const [setting] = all(sqlite, "SELECT key, value FROM settings") as {
        key: string;
        value: string;
      }[];
      expect(setting?.key).toBe(MAIL_TOPICS_SETTING_KEY);
      expect((JSON.parse(setting!.value) as string[]).sort()).toEqual([
        "provider:event:google.gmail_new_message",
        "provider:event:microsoft.outlook_new_message",
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("keeps no setting where no mailbox was collected", () => {
    const sqlite = database([["mine", null, "order.created"]]);
    try {
      migrate(sqlite);
      expect(all(sqlite, "SELECT key FROM settings")).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});
