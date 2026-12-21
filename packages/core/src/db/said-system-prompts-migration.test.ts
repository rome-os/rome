import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describe, expect, it } from "@rstest/core";

const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle/system");
const TAG = "0182_drop_said_system_prompts";

function migrationSql(tag: string): string[] {
  return readFileSync(join(MIGRATIONS_DIR, `${tag}.sql`), "utf8")
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

describe("the said system prompts migration", () => {
  it("drops the system prompts said in chats on connections, as the guardian or copied by the legacy backfill before it, and nothing else", () => {
    const journal = JSON.parse(
      readFileSync(join(MIGRATIONS_DIR, "meta/_journal.json"), "utf8"),
    ) as { entries: { tag: string }[] };
    const tags = journal.entries.map((entry) => entry.tag);
    expect(tags).toContain(TAG);
    const sqlite = new Database(":memory:");
    sqlite.pragma("foreign_keys = ON");
    for (const tag of tags.slice(0, tags.indexOf(TAG))) {
      for (const statement of migrationSql(tag)) sqlite.exec(statement);
    }
    sqlite.exec(
      "INSERT INTO chats (platform, key, kind, started_at) VALUES ('discord', 'dm:bot:ana', 'dm', 1), ('webchat', 'concierge', 'dm', 1)",
    );
    const insert = sqlite.prepare(
      "INSERT INTO chat_messages (chat_id, key, sender_account_id, sender_agent, text, parts, said_at) VALUES (?, ?, ?, ?, ?, '[]', ?)",
    );
    // A Discord DM: Ana's message, the Concierge's answer, and a task's
    // report said as the guardian.
    insert.run(1, "100", "ana", null, "Hi", 1);
    insert.run(1, "101", "bot", "core:concierge", "Hello", 2);
    insert.run(1, "transcript-message:channel:x:turn-2:user", "guardian", null, "<task_events>", 3);
    // A reminder the legacy chats backfill copied before this migration: no
    // sender, keyed by Rome's own id.
    insert.run(1, "rome:transcript-message:channel:x:turn-3:user", null, null, "<reminder>", 4);
    // A message the platform gave no id, from someone Rome could not name.
    insert.run(1, "rome:in-7", null, null, "Hello?", 5);
    // The dashboard keeps the guardian's own lines.
    insert.run(2, "transcript-message:fork:turn-1:user", "guardian", null, "Plan a trip", 6);
    sqlite.exec(
      "INSERT INTO agent_turn_messages (message_id, session_id, turn_id, role) VALUES (1, 'channel:x', 'turn-1', 'prompt'), (3, 'channel:x', 'turn-2', 'prompt'), (4, 'channel:x', 'turn-3', 'prompt')",
    );

    for (const statement of migrationSql(TAG)) sqlite.exec(statement);

    expect(
      sqlite.prepare("SELECT chat_id AS chat, key FROM chat_messages ORDER BY id").all(),
    ).toEqual([
      { chat: 1, key: "100" },
      { chat: 1, key: "101" },
      { chat: 1, key: "rome:in-7" },
      { chat: 2, key: "transcript-message:fork:turn-1:user" },
    ]);
    expect(sqlite.prepare("SELECT message_id AS id FROM agent_turn_messages").all()).toEqual([
      { id: 1 },
    ]);
  });
});
