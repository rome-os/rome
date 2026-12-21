import { eq } from "drizzle-orm";
import type { AppDbContext } from "@rome-os/app-runtime";
import { settings } from "../db/schema.js";

// `githubWebhookSecret` is the HMAC secret for Rome's OWN GitHub webhook (no
// Composio): `connector:connector_github_subscribe` mints it and registers it on the
// repo/org hook, and the `/webhook` handler's GitHub branch verifies inbound
// `X-Hub-Signature-256` against it. One secret per instance, shared by every
// GitHub hook Rome registers.
//
// `googleWebhookSecret` signs the Gmail announcements Rome Cloud's Google
// gateway deposits for this instance, and `googleHistory` is where each
// watched mailbox's history was last read, as JSON (watch/adapters/google).
//
// `composioDepositSecret` signs the trigger events Rome Cloud's Composio
// gateway deposits for this instance (api/composio-webhook.ts).
//
// `microsoftWebhookSecret` signs the Outlook notifications Rome Cloud's
// Microsoft gateway deposits for this instance, and `microsoftDelta` is where
// each watched mailbox's inbox was last read, as JSON (watch/adapters/microsoft).
export type SettingsKey =
  | "githubWebhookSecret"
  | "googleWebhookSecret"
  | "googleHistory"
  | "microsoftWebhookSecret"
  | "microsoftDelta"
  | "composioDepositSecret";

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
