import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { expect, it } from "@rstest/core";

const migration = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../drizzle/system",
    "0205_account_by_connecting.sql",
  ),
  "utf8",
);

it("marks a second connected account of a person's, and no other", () => {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE identity_accounts (
      platform text NOT NULL, account_id text NOT NULL, identity_id text NOT NULL,
      created_at integer NOT NULL, PRIMARY KEY(platform, account_id)
    );
    CREATE TABLE connection_grants (
      custody text PRIMARY KEY NOT NULL, state text NOT NULL, platform text, account_id text
    );
    INSERT INTO identity_accounts VALUES
      ('whatsapp', 'coded', 'me', 1), ('whatsapp', 'first', 'me', 2),
      ('whatsapp', 'second', 'me', 2), ('whatsapp', 'gone', 'me', 3),
      ('whatsapp', 'hers', 'ada', 4), ('telegram', 'only', 'me', 5);
    INSERT INTO connection_grants VALUES
      ('1', 'authorized', 'whatsapp', 'first'), ('2', 'degraded', 'whatsapp', 'second'),
      ('3', 'unauthorized', 'whatsapp', 'gone'), ('4', 'authorized', 'whatsapp', 'hers'),
      ('5', 'authorized', 'telegram', 'only');
  `);
  for (const statement of migration.split("--> statement-breakpoint")) sqlite.exec(statement);

  const marked = sqlite.prepare("SELECT account_id FROM identity_accounts WHERE by_connecting");
  expect(marked.pluck().all()).toEqual(["second"]);
});
