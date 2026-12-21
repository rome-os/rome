// This app's database in memory, migrated, for tests that store settings or
// events.

import { fileURLToPath } from "node:url";
import type { AppDbContext } from "@rome-os/app-runtime";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";

export function connectorDb(): { db: AppDbContext; close: () => void } {
  const sqlite = new Database(":memory:");
  const connection = drizzle(sqlite) as unknown as BetterSQLite3Database<Record<string, never>>;
  migrate(connection, {
    migrationsFolder: fileURLToPath(new URL("../db/migrations", import.meta.url)),
    migrationsTable: "__drizzle_migrations_app_connector",
  });
  return {
    db: { connection, tablePrefix: "connector", tableName: (name) => `connector__${name}` },
    close: () => sqlite.close(),
  };
}
