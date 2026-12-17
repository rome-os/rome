import { resolve } from "node:path";
import type { AppStartedEvent, AppStartedHookDeps } from "@rome-os/app-runtime";
import { describe, expect, it, rs } from "@rstest/core";
import Database from "better-sqlite3";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { SettingsStore } from "../../api/settings-store.js";
import { createHook } from "./index.js";

const event: AppStartedEvent = {
  type: "app-started",
  version: 1,
  appId: "connector",
  appVersion: "0.13.0",
};

function makeDeps(core: Map<string, unknown>): AppStartedHookDeps {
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
    appId: "connector",
    logger: { info: rs.fn(), warn: rs.fn(), error: rs.fn(), debug: rs.fn() },
    appContext: { db: { connection }, repositories: { settings } },
  } as unknown as AppStartedHookDeps;
}

describe("connector app-started hook", () => {
  it("puts the key this app verifies with into core over an older one", async () => {
    const core = new Map<string, unknown>([["githubAppDepositSecret", "from-a-watch"]]);
    const deps = makeDeps(core);
    await new SettingsStore(deps.appContext.db).set("githubWebhookSecret", "verifier");

    await createHook(deps).onAppStarted(event);

    expect(core.get("githubAppDepositSecret")).toBe("verifier");
  });

  it("mints no key on a Rome that never followed GitHub", async () => {
    const core = new Map<string, unknown>();
    const deps = makeDeps(core);

    await createHook(deps).onAppStarted(event);

    expect(core.has("githubAppDepositSecret")).toBe(false);
    expect(await new SettingsStore(deps.appContext.db).get("githubWebhookSecret")).toBeNull();
  });
});
