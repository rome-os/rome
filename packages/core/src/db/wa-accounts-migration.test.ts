import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "@rstest/core";

const migration = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle/system", "0203_wa_accounts.sql"),
  "utf8",
);

/** A mirror as it was before rows named an account, on a Rome set up by `setup`. */
function migrated(setup: string): Database.Database {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE connections (id text PRIMARY KEY NOT NULL, connection_kind text NOT NULL);
    CREATE TABLE connection_grants (
      custody text PRIMARY KEY NOT NULL, state text NOT NULL, profile text, account_id text
    );
    CREATE TABLE channels (
      id text PRIMARY KEY NOT NULL, connection_kind text NOT NULL, platform_account_id text,
      created_at integer NOT NULL
    );
    CREATE TABLE wa_contacts (
      jid text PRIMARY KEY NOT NULL, phone_number text, name text, notify text, verified_name text,
      img_url text, first_synced_at integer NOT NULL, updated_at integer NOT NULL
    );
    CREATE TABLE wa_chats (
      jid text PRIMARY KEY NOT NULL, name text, is_group integer DEFAULT false NOT NULL,
      last_message_at integer, unread_count integer, archived integer DEFAULT false NOT NULL,
      updated_at integer NOT NULL
    );
    CREATE TABLE wa_messages (
      id text NOT NULL, chat_jid text NOT NULL, sender_jid text,
      from_me integer DEFAULT false NOT NULL, timestamp integer NOT NULL, type text, text text,
      has_media integer DEFAULT false NOT NULL, push_name text, reacts_to_id text,
      created_at integer NOT NULL, PRIMARY KEY(chat_jid, id)
    );
    CREATE INDEX idx_wa_messages_chat_ts ON wa_messages (chat_jid, timestamp);
    INSERT INTO wa_contacts VALUES ('ada', '1', 'Ada', 'A', 'V', 'https://x', 1, 2);
    INSERT INTO wa_chats VALUES ('ada', 'Ada', 0, 3, 4, 1, 5);
    INSERT INTO wa_messages VALUES
      ('z', 'ada', 'ada', 0, 10, 'image', 'first', 1, 'Ada', NULL, 11),
      ('a', 'ada', NULL, 1, 10, 'reaction', 'ok', 0, NULL, 'z', 12);
  `);
  sqlite.exec(setup);
  for (const statement of migration.split("--> statement-breakpoint")) sqlite.exec(statement);
  return sqlite;
}

const accountsIn = (sqlite: Database.Database) =>
  ["wa_contacts", "wa_chats", "wa_messages"].flatMap((table) =>
    sqlite.prepare(`SELECT DISTINCT account FROM ${table}`).pluck().all(),
  );

const connected = (state: string, profile: string, account: string) => `
  INSERT INTO connections VALUES ('tg', 'telegram'), ('wa', 'whatsapp');
  INSERT INTO connection_grants VALUES
    ('tg', 'authorized', '{}', 'bot'), ('wa', '${state}', '${profile}', ${account});`;

describe("the WhatsApp accounts migration", () => {
  it("keeps every row whole and in order", () => {
    const sqlite = migrated(connected("authorized", "{}", "'me'"));
    expect(sqlite.prepare("SELECT * FROM wa_contacts").raw().all()).toEqual([
      ["me", "ada", "1", "Ada", "A", "V", "https://x", 1, 2],
    ]);
    expect(sqlite.prepare("SELECT * FROM wa_chats").raw().all()).toEqual([
      ["me", "ada", "Ada", 0, 3, 4, 1, 5],
    ]);
    // Two messages of one second are told in the order they were stored.
    expect(sqlite.prepare("SELECT * FROM wa_messages ORDER BY rowid").raw().all()).toEqual([
      ["me", "z", "ada", "ada", 0, 10, "image", "first", 1, "Ada", null, 11],
      ["me", "a", "ada", null, 1, 10, "reaction", "ok", 0, null, "z", 12],
    ]);
  });

  it.each([
    ["the connected account", connected("authorized", "{}", "'me'"), "me"],
    ["an account that needs reconnecting", connected("degraded", "{}", "'me'"), "me"],
    [
      "the account a grant's profile names",
      connected("authorized", '{"phoneNumber":"1","jid":"me"}', "NULL"),
      "me",
    ],
    [
      "the account disconnected last",
      "INSERT INTO channels VALUES ('telegram', 'telegram', 'bot', 1), ('whatsapp', 'whatsapp', 'was', 1);",
      "was",
    ],
    ["no account when Rome knows none", "", ""],
  ])("gives what is stored to %s", (_, setup, account) => {
    expect(accountsIn(migrated(setup))).toEqual([account, account, account]);
  });
});
