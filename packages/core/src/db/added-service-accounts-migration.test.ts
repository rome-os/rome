import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { expect, it } from "@rstest/core";

const migration = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../drizzle/system",
    "0205_added_service_accounts.sql",
  ),
  "utf8",
);

it("gives the account of each added service the address and the tools of the service", () => {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE connections (id text PRIMARY KEY NOT NULL, connection_kind text NOT NULL);
    CREATE TABLE added_services (
      id text PRIMARY KEY NOT NULL, name text NOT NULL, address text NOT NULL,
      tools text NOT NULL, tools_read_at integer NOT NULL
    );
    INSERT INTO connections VALUES ('g', 'google'), ('d', 'docs_1'), ('w', 'wiki_1');
    INSERT INTO added_services VALUES
      ('docs_1', 'Docs', 'https://docs', '[{"name":"search"}]', 1),
      ('wiki_1', 'Wiki', 'https://wiki', '[]', 2);
  `);
  for (const statement of migration.split("--> statement-breakpoint")) sqlite.exec(statement);
  const rows = (table: string) => sqlite.prepare(`SELECT * FROM ${table} ORDER BY 1`).raw().all();
  expect(rows("added_service_accounts")).toEqual([
    ["d", "https://docs", '[{"name":"search"}]', 1],
    ["w", "https://wiki", "[]", 2],
  ]);
  expect(rows("added_services")).toEqual([
    ["docs_1", "Docs", "https://docs"],
    ["wiki_1", "Wiki", "https://wiki"],
  ]);
});
