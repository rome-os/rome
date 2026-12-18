import { sql } from "drizzle-orm";
import type { DrizzleDb } from "../index.js";

/** Hooks registered by the Connector keep their signing key until registration
 * moves into Core. The app creates this table on install and can add a key later. */
export function connectorGithubSecret(db: DrizzleDb): string | undefined {
  if (!db.get(sql`SELECT 1 FROM sqlite_schema WHERE type='table' AND name='connector__settings'`))
    return undefined;
  return db.get<{ value: string }>(
    sql`SELECT value FROM connector__settings WHERE key='githubWebhookSecret'`,
  )?.value;
}
