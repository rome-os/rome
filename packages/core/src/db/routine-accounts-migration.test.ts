import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { expect, it } from "@rstest/core";

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle/system");
const TAG = "0192_routines_name_account";

function migrationSql(tag: string): string[] {
  return readFileSync(join(MIGRATIONS_DIR, `${tag}.sql`), "utf8")
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

/** A database migrated up to, but not including, this migration. */
function databaseBefore(): Database.Database {
  const { entries } = JSON.parse(
    readFileSync(join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8"),
  ) as { entries: { tag: string }[] };
  const tags = entries.map(({ tag }) => tag);
  const sqlite = new Database(":memory:");
  for (const tag of tags.slice(0, tags.indexOf(TAG)))
    for (const statement of migrationSql(tag)) sqlite.exec(statement);
  return sqlite;
}

it("moves each saved call to its service's tool, with the account it was for", () => {
  const sqlite = databaseBefore();
  const name = sqlite.prepare("INSERT INTO connector_names VALUES (?, 'shopify', ?, ?)");
  name.run("shopify", "one.myshopify.com", "c1");
  name.run("shopify-two-myshopify-com", "two.myshopify.com", null);
  const save = sqlite.prepare(
    `INSERT INTO routines (id, name, trigger, action_name, args, created_at)
     VALUES (?, ?, '{}', ?, ?, 0)`,
  );
  const args = { path: "/x", body: { query: "{ shop }" } };
  const own = JSON.stringify(args);
  const byService = (over: object) =>
    JSON.stringify({ service: "shopify", tool: "call", args, ...over });
  save.run("first", "Orders", "shopify:call", own);
  save.run("second", "call", "shopify-two-myshopify-com:call", own);
  const old = "system:call_account_tool";
  save.run("any", old, old, byService({}));
  save.run("named", "Stock", old, byService({ account: "two.myshopify.com" }));
  save.run("held", "Stock", old, byService({ connection: "c1" }));
  save.run("gone", "Stock", old, byService({ connection: "c9" }));
  save.run("other", "Hello", "system:send_message", own);
  save.run("bare", "Hello", "send_message", own);

  for (const statement of migrationSql(TAG)) sqlite.exec(statement);

  const rows = sqlite.prepare("SELECT * FROM routines").all() as Record<string, string>[];
  const saved = Object.fromEntries(
    rows.map((row) => [row.id, [row.name, row.action_name, row.account, JSON.parse(row.args)]]),
  );
  expect(saved).toEqual({
    first: ["Orders", "shopify:call", "one.myshopify.com", args],
    second: ["shopify:call", "shopify:call", "two.myshopify.com", args],
    any: ["shopify:call", "shopify:call", null, args],
    named: ["Stock", "shopify:call", "two.myshopify.com", args],
    held: ["Stock", "shopify:call", "one.myshopify.com", args],
    gone: ["Stock", "shopify:call", "an account that was disconnected", args],
    other: ["Hello", "system:send_message", null, args],
    bare: ["Hello", "send_message", null, args],
  });
  expect(
    sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = 'connector_names'").get(),
  ).toBeUndefined();
  sqlite.close();
});
