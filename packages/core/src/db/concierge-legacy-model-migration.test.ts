import { readFileSync } from "node:fs";
import { describe, expect, it } from "@rstest/core";
import Database from "better-sqlite3";

const migration = readFileSync(
  new URL("../../drizzle/system/0164_concierge_legacy_model_provenance.sql", import.meta.url),
  "utf8",
);

describe("Concierge legacy model provenance migration", () => {
  it("records a Concierge chat's old default as Rome's, and leaves every other chat as it is", () => {
    const db = new Database(":memory:");
    try {
      db.exec(
        "CREATE TABLE rome_sessions (id text, agent_name text, large_model_selection text, large_model_selection_by text)",
      );
      const insert = db.prepare("INSERT INTO rome_sessions VALUES (?, ?, ?, ?)");
      const rows: Array<[string, string | null, string | null, string | null]> = [
        // Rome's old defaults, from before chats recorded who chose.
        ["concierge", "core:concierge", "anthropic/claude-sonnet-5-5", null],
        ["topic", "core:concierge", "openai/gpt-6-luna", null],
        ["visitor-main", "core:concierge", "openai/gpt-5.6-terra", null],
        ["legacy-agent", "concierge", "anthropic/claude-sonnet-5-5", null],
        // Recorded since: the owner's pick, and Rome's.
        ["owner", "core:concierge", "anthropic/claude-sonnet-5-5", "owner"],
        ["kept", "core:concierge", "openai/gpt-6-luna", "kept"],
        // Not an old default.
        ["strong", "core:concierge", "openai/gpt-6.1-sol", null],
        ["none", "core:concierge", null, null],
        // Not a Concierge chat: a dashboard chat, a task chat, an app visitor's chat.
        ["dashboard", null, "anthropic/claude-sonnet-5-5", null],
        ["task", "main", "openai/gpt-6-luna", null],
        ["app-visitor", "core:app-visitor", "anthropic/claude-sonnet-5-5", null],
      ];
      for (const row of rows) insert.run(...row);
      db.exec(migration);
      const by = () =>
        Object.fromEntries(
          (
            db.prepare("SELECT id, large_model_selection_by AS by FROM rome_sessions").all() as {
              id: string;
              by: string | null;
            }[]
          ).map((row) => [row.id, row.by]),
        );
      const once = by();
      expect(once).toEqual({
        concierge: "auto",
        topic: "auto",
        "visitor-main": "auto",
        "legacy-agent": "auto",
        owner: "owner",
        kept: "kept",
        strong: null,
        none: null,
        dashboard: null,
        task: null,
        "app-visitor": null,
      });
      // The model itself moves at the chat's next turn, not here.
      expect(
        db.prepare("SELECT large_model_selection FROM rome_sessions WHERE id = 'concierge'").get(),
      ).toEqual({ large_model_selection: "anthropic/claude-sonnet-5-5" });
      db.exec(migration);
      expect(by()).toEqual(once);
    } finally {
      db.close();
    }
  });
});
