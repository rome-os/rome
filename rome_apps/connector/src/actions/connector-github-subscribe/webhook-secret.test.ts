import { resolve } from "node:path";
import type { AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { describe, expect, it } from "@rstest/core";
import Database from "better-sqlite3";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { SettingsStore } from "../../api/settings-store.js";
import { ensureGithubWebhookSecret } from "./index.js";

function makeDeps(core = new Map<string, unknown>()): AppActionRuntimeDeps {
  const connection = drizzle(new Database(":memory:")) as unknown as BetterSQLite3Database<
    Record<string, never>
  >;
  migrate(connection, {
    migrationsFolder: resolve(__dirname, "../../db/migrations"),
    migrationsTable: "__drizzle_migrations_app_connector",
  });
  const settings = {
    get: async (key: string) => core.get(key) ?? null,
    set: async (key: string, value: unknown) => void core.set(key, value),
  };
  return {
    appContext: { db: { connection }, repositories: { settings } },
  } as unknown as AppActionRuntimeDeps;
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

  it("copies the secret into core's setting", async () => {
    const core = new Map<string, unknown>();
    const secret = await ensureGithubWebhookSecret(makeDeps(core));
    expect(core.get("githubAppDepositSecret")).toBe(secret);
  });

  it("puts this app's secret back over a different value in core", async () => {
    const core = new Map<string, unknown>([["githubAppDepositSecret", "other"]]);
    const deps = makeDeps(core);
    await new SettingsStore(deps.appContext.db).set("githubWebhookSecret", "kept");
    await ensureGithubWebhookSecret(deps);
    expect(core.get("githubAppDepositSecret")).toBe("kept");
  });
});
