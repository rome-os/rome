import { readFileSync } from "node:fs";
import { describe, expect, it } from "@rstest/core";
import Database from "better-sqlite3";
import { canonicalModelSelection } from "@rome/api-types/models";

const migration = readFileSync(
  new URL("../../drizzle/system/0185_retire_old_models.sql", import.meta.url),
  "utf8",
);

const RETIRED = {
  "anthropic/claude-opus-5[1m]": "anthropic/claude-opus-5-6[1m]",
  "anthropic/claude-opus-4-8[1m]": "anthropic/claude-opus-5-6[1m]",
  "anthropic/claude-opus-4-6[1m]": "anthropic/claude-opus-5-6[1m]",
  "openai/gpt-6-astra": "openai/gpt-6.3-astra",
  "openai/gpt-6-sol": "openai/gpt-6.2-sol",
  "openai/gpt-5.6-sol": "openai/gpt-6.2-sol",
  "openai/gpt-5.6-luna": "openai/gpt-6-luna",
};

describe("retired models migration", () => {
  it("moves every chat on a retired model, whoever chose it, and the default preference", () => {
    const db = new Database(":memory:");
    try {
      db.exec(
        "CREATE TABLE rome_sessions (id text, large_model_selection text, large_model_selection_by text)",
      );
      db.exec("CREATE TABLE settings (key text, value text)");
      const insert = db.prepare("INSERT INTO rome_sessions VALUES (?, ?, ?)");
      for (const [index, retired] of Object.keys(RETIRED).entries()) {
        insert.run(`owner-${index}`, retired, "owner");
        insert.run(`auto-${index}`, retired, "auto");
      }
      insert.run("kept", "openai/gpt-6.1-sol", "kept");
      insert.run("unknown", "something-else", null);
      db.prepare("INSERT INTO settings VALUES (?, ?)").run(
        "webchatLargeModel",
        JSON.stringify("openai/gpt-6-astra"),
      );
      db.prepare("INSERT INTO settings VALUES (?, ?)").run(
        "other",
        JSON.stringify("openai/gpt-6-sol"),
      );
      db.exec(migration);
      const rows = () =>
        db.prepare("SELECT id, large_model_selection AS model FROM rome_sessions").all() as {
          id: string;
          model: string;
        }[];
      for (const [index, successor] of Object.values(RETIRED).entries()) {
        const moved = rows().filter((row) => row.id.endsWith(`-${index}`));
        expect(moved.map((row) => row.model)).toEqual([successor, successor]);
      }
      expect(rows().find((row) => row.id === "kept")?.model).toBe("openai/gpt-6.1-sol");
      expect(rows().find((row) => row.id === "unknown")?.model).toBe("something-else");
      const settings = db.prepare("SELECT key, value FROM settings").all();
      expect(settings).toEqual([
        { key: "webchatLargeModel", value: JSON.stringify("openai/gpt-6.3-astra") },
        { key: "other", value: JSON.stringify("openai/gpt-6-sol") },
      ]);
    } finally {
      db.close();
    }
  });

  it("reads a retired choice from an older client as its successor, as the migration moves it", () => {
    for (const [retired, successor] of Object.entries(RETIRED)) {
      expect(canonicalModelSelection(retired)).toBe(successor);
    }
  });
});
