// This app's database in memory, migrated, for tests that store settings or
// events.

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppDbContext } from "@rome-os/app-runtime";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

export function connectorDb(): { db: AppDbContext; close: () => void } {
  const sqlite = new Database(":memory:");
  const connection = drizzle(sqlite) as unknown as BetterSQLite3Database<Record<string, never>>;
  migrate(connection, {
    // Not `new URL("../db/migrations", import.meta.url)`: `rome build` compiles
    // this file too, and Rspack fails to resolve a folder in that form.
    migrationsFolder: resolve(dirname(fileURLToPath(import.meta.url)), "../db/migrations"),
    migrationsTable: "__drizzle_migrations_app_connector",
  });
  return {
    db: { connection, tablePrefix: "connector", tableName: (name) => `connector__${name}` },
    close: () => sqlite.close(),
  };
}
