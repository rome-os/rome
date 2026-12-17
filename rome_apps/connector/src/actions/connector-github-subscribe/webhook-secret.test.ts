import { resolve } from "node:path";
import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { describe, expect, it } from "@rstest/core";
import Database from "better-sqlite3";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { SettingsStore } from "../../api/settings-store.js";
import { ensureGithubWebhookSecret } from "./index.js";

function makeDeps(): AppActionRuntimeDeps {
  const connection = drizzle(new Database(":memory:")) as unknown as BetterSQLite3Database<
    Record<string, never>
  >;
  migrate(connection, {
    migrationsFolder: resolve(__dirname, "../../db/migrations"),
    migrationsTable: "__drizzle_migrations_app_connector",
  });
  return { appContext: { db: { connection } } } as unknown as AppActionRuntimeDeps;
}

describe("ensureGithubWebhookSecret", () => {
  it("gives two first-time callers the same secret, the one stored", async () => {
    const deps = makeDeps();
    const [a, b] = await Promise.all([
      ensureGithubWebhookSecret(deps),
      ensureGithubWebhookSecret(deps),
    ]);
    expect(a).toBe(b);
    const stored = await new SettingsStore(deps.appContext.db).get("githubWebhookSecret");
    expect(stored).toBe(a);
  });

  it("reuses the stored secret", async () => {
    const deps = makeDeps();
    await new SettingsStore(deps.appContext.db).set("githubWebhookSecret", "kept");
    expect(await ensureGithubWebhookSecret(deps)).toBe("kept");
  });
});
