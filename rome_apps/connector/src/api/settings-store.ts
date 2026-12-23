import { eq } from "drizzle-orm";
import type { AppDbContext } from "@rome-os/app-runtime";
import { settings } from "../db/schema.js";

// `composioDepositSecret` signs the trigger events Rome Cloud's Composio
// gateway deposits for this instance (api/composio-webhook.ts).
//
// Core owns three more keys, and reads each once to go on from it:
// `googleHistory` and `microsoftDelta`, where the mail was read to
// (db/repositories/old-mail-watches.ts), and `githubWebhookSecret`, the secret on
// the GitHub webhooks this app made (db/repositories/github-webhooks.ts).
export type SettingsKey = "composioDepositSecret";

export class SettingsStore {
  constructor(private readonly db: AppDbContext) {}

  async get(key: SettingsKey): Promise<string | null> {
    const rows = await this.db.connection.select().from(settings).where(eq(settings.key, key));
    return rows[0]?.value ?? null;
  }

  async set(key: SettingsKey, value: string): Promise<void> {
    await this.db.connection
      .insert(settings)
      .values({ key, value, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: settings.key,
        set: { value, updatedAt: new Date() },
      });
  }

  /** Stores `value` unless the key holds one already, and answers what the
   *  key holds after: of two callers racing, both get the first value. */
  async setIfAbsent(key: SettingsKey, value: string): Promise<string> {
    await this.db.connection
      .insert(settings)
      .values({ key, value, updatedAt: new Date() })
      .onConflictDoNothing({ target: settings.key });
    return (await this.get(key)) ?? value;
  }

  async delete(key: SettingsKey): Promise<void> {
    await this.db.connection.delete(settings).where(eq(settings.key, key));
  }
}
