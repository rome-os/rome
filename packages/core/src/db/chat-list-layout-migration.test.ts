import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "@rstest/core";
import { CHAT_LIST_LAYOUT_SETTING_KEY } from "@rome/api-types/chat-list-layout";

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle/system");
const TAG = "0162_chat_list_layout";

function migrationSql(tag: string): string[] {
  return readFileSync(join(MIGRATIONS_DIR, `${tag}.sql`), "utf8")
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

/** A database migrated up to, but not including, the chat list layout migration. */
function databaseBeforeMigration(): Database.Database {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  const tags = journal.entries.map((entry) => entry.tag);
  expect(tags).toContain(TAG);
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  for (const tag of tags.slice(0, tags.indexOf(TAG))) {
    for (const statement of migrationSql(tag)) sqlite.exec(statement);
  }
  return sqlite;
}

function addSession(
  sqlite: Database.Database,
  id: string,
  fields: { type: string; sourceChannel?: string; chatPlatform?: string },
): void {
  sqlite
    .prepare(
      `INSERT INTO rome_sessions
        (id, name, project_name, type, source_channel, chat_platform, created_at, activity_at)
       VALUES (?, ?, 'default', ?, ?, ?, 0, 0)`,
    )
    .run(id, id, fields.type, fields.sourceChannel ?? null, fields.chatPlatform ?? null);
}

function migratedLayout(sqlite: Database.Database): unknown {
  for (const statement of migrationSql(TAG)) sqlite.exec(statement);
  const row = sqlite
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(CHAT_LIST_LAYOUT_SETTING_KEY) as { value: string } | undefined;
  sqlite.close();
  return row ? JSON.parse(row.value) : undefined;
}

describe("the chat list layout migration", () => {
  it("leaves a fresh database on the default", () => {
    expect(migratedLayout(databaseBeforeMigration())).toBeUndefined();
  });

  it("keeps Chat and Agent for a Rome that holds a dashboard chat", () => {
    const sqlite = databaseBeforeMigration();
    addSession(sqlite, "concierge", {
      type: "channel",
      sourceChannel: "webchat",
      chatPlatform: "webchat",
    });
    expect(migratedLayout(sqlite)).toBe("chat_and_agent");
  });

  it("counts a dashboard chat the Chats switch has not moved yet", () => {
    const sqlite = databaseBeforeMigration();
    addSession(sqlite, "old-chat", { type: "channel", sourceChannel: "webchat" });
    expect(migratedLayout(sqlite)).toBe("chat_and_agent");
  });

  it("counts no routine run or conversation on another platform", () => {
    const sqlite = databaseBeforeMigration();
    addSession(sqlite, "run", { type: "routine" });
    addSession(sqlite, "slack", { type: "channel", sourceChannel: "slack", chatPlatform: "slack" });
    expect(migratedLayout(sqlite)).toBeUndefined();
  });

  it("never replaces a stored layout", () => {
    const sqlite = databaseBeforeMigration();
    addSession(sqlite, "concierge", { type: "channel", chatPlatform: "webchat" });
    sqlite
      .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)")
      .run(CHAT_LIST_LAYOUT_SETTING_KEY, JSON.stringify("agent_only"));
    expect(migratedLayout(sqlite)).toBe("agent_only");
  });
});
