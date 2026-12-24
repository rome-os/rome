import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "@rstest/core";

const migration = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../drizzle/system",
    "0204_linkedin_accounts.sql",
  ),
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
    CREATE TABLE linkedin_threads (
      thread_id text PRIMARY KEY NOT NULL, thread_url text NOT NULL, person_name text,
      conversation_name text, is_group integer, last_message_preview text, last_message_at integer,
      unread integer DEFAULT false NOT NULL, counterparty_type text, category text,
      last_synced_at integer, participants_last_read_at integer, first_synced_at integer NOT NULL,
      updated_at integer NOT NULL
    );
    CREATE TABLE linkedin_messages (
      message_id text NOT NULL, thread_id text NOT NULL, sent_at integer, sender_name text,
      sender_profile_url text, sender_headline text, sender_type text,
      sender_is_self integer DEFAULT false NOT NULL, text text, subject text,
      reaction_count integer, created_at integer NOT NULL, PRIMARY KEY(thread_id, message_id)
    );
    CREATE INDEX idx_linkedin_messages_thread_sent ON linkedin_messages (thread_id, sent_at);
    CREATE TABLE linkedin_participants (
      participant_id text PRIMARY KEY NOT NULL, name text, headline text, profile_url text,
      type text, is_self integer DEFAULT false NOT NULL, last_successful_sync_at integer,
      profile_sync_failure_count integer DEFAULT 0 NOT NULL, profile_sync_retry_at integer,
      first_synced_at integer NOT NULL, updated_at integer NOT NULL
    );
    CREATE TABLE linkedin_thread_participants (
      thread_id text NOT NULL, participant_id text NOT NULL, first_synced_at integer NOT NULL,
      PRIMARY KEY(thread_id, participant_id)
    );
    CREATE INDEX idx_linkedin_thread_participants_participant
      ON linkedin_thread_participants (participant_id);
    INSERT INTO linkedin_threads VALUES
      ('t', 'https://t', 'Ada', 'Chat', 0, 'last', 1, 1, 'member', 'INBOX', 2, 3, 4, 5);
    INSERT INTO linkedin_messages VALUES
      ('z', 't', 10, 'Ada', 'https://ada', 'Engineer', 'member', 0, 'first', 'Hi', 2, 11),
      ('a', 't', 10, 'Me', NULL, NULL, 'member', 1, 'second', NULL, NULL, 12);
    INSERT INTO linkedin_participants VALUES
      ('ada', 'Ada', 'Engineer', 'https://ada', 'member', 0, 6, 1, 7, 8, 9);
    INSERT INTO linkedin_thread_participants VALUES ('t', 'ada', 13);
  `);
  sqlite.exec(setup);
  for (const statement of migration.split("--> statement-breakpoint")) sqlite.exec(statement);
  return sqlite;
}

const accountsIn = (sqlite: Database.Database) =>
  [
    "linkedin_threads",
    "linkedin_messages",
    "linkedin_participants",
    "linkedin_thread_participants",
  ].flatMap((table) => sqlite.prepare(`SELECT DISTINCT account FROM ${table}`).pluck().all());

const connected = (state: string, profile: string, account: string) => `
  INSERT INTO connections VALUES ('tg', 'telegram'), ('li', 'linkedin');
  INSERT INTO connection_grants VALUES
    ('tg', 'authorized', '{}', 'bot'), ('li', '${state}', '${profile}', ${account});`;

describe("the LinkedIn accounts migration", () => {
  it("keeps every row whole and in order", () => {
    const sqlite = migrated(connected("authorized", "{}", "'me'"));
    const rows = (table: string) =>
      sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).raw().all();
    expect(rows("linkedin_threads")).toEqual([
      ["me", "t", "https://t", "Ada", "Chat", 0, "last", 1, 1, "member", "INBOX", 2, 3, 4, 5],
    ]);
    // Two messages of one second are told in the order they were stored.
    expect(rows("linkedin_messages")).toEqual([
      ["me", "z", "t", 10, "Ada", "https://ada", "Engineer", "member", 0, "first", "Hi", 2, 11],
      ["me", "a", "t", 10, "Me", null, null, "member", 1, "second", null, null, 12],
    ]);
    expect(rows("linkedin_participants")).toEqual([
      ["me", "ada", "Ada", "Engineer", "https://ada", "member", 0, 6, 1, 7, 8, 9],
    ]);
    expect(rows("linkedin_thread_participants")).toEqual([["me", "t", "ada", 13]]);
  });

  it.each([
    ["the connected account", connected("authorized", "{}", "'me'"), "me"],
    ["an account that needs reconnecting", connected("degraded", "{}", "'me'"), "me"],
    [
      "the account a grant's profile names",
      connected("authorized", '{"publicId":"x","plainId":"me"}', "NULL"),
      "me",
    ],
    [
      "the account disconnected last",
      "INSERT INTO channels VALUES ('telegram', 'telegram', 'bot', 1), ('linkedin', 'linkedin', 'was', 1);",
      "was",
    ],
    ["no account when Rome knows none", "", ""],
  ])("gives what is stored to %s", (_, setup, account) => {
    expect(accountsIn(migrated(setup))).toEqual([account, account, account, account]);
  });
});
