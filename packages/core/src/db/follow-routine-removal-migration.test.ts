import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { expect, it } from "@rstest/core";

const MIGRATION = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../drizzle/system/0189_drop_follow_routines.sql",
);

it("deletes the follow routines and their runs, and nothing else", () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(`
      CREATE TABLE routines (id text PRIMARY KEY NOT NULL, key text UNIQUE);
      CREATE TABLE routine_runs (
        id text PRIMARY KEY NOT NULL,
        routine_id text NOT NULL REFERENCES routines(id)
      );
    `);
    for (const [id, key] of [
      ["follow", "concierge-follow:github:acme/widgets:provider:event:github.push"],
      ["brief", "concierge-brief:daily"],
      // A key someone chose: the reserved prefix is in lower case.
      ["chosen", "Concierge-Follow:weekly"],
      ["mine", null],
    ]) {
      sqlite.prepare("INSERT INTO routines (id, key) VALUES (?, ?)").run(id, key);
      sqlite.prepare("INSERT INTO routine_runs (id, routine_id) VALUES (?, ?)").run(id, id);
    }
    for (const statement of readFileSync(MIGRATION, "utf8").split("--> statement-breakpoint"))
      sqlite.exec(statement);
    const left = [{ id: "brief" }, { id: "chosen" }, { id: "mine" }];
    expect(sqlite.prepare("SELECT id FROM routines ORDER BY id").all()).toEqual(left);
    expect(sqlite.prepare("SELECT id FROM routine_runs ORDER BY id").all()).toEqual(left);
  } finally {
    sqlite.close();
  }
});
