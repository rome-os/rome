import { eq } from "drizzle-orm";
import type { AppDbContext } from "@rome-os/app-runtime";
import { settings } from "../db/schema.js";

// The Composio API key is NOT a setting — it lives in the CLI session
// (`~/.composio/user_data.json`), read live via `readSessionApiKey`. Only the
// webhook subscription Rome registers upstream is app-owned state.
//
// `githubWebhookSecret` is the HMAC secret for Rome's OWN GitHub webhook (no
// Composio): `connector:connector_github_subscribe` mints it and registers it on the
// repo/org hook, and the `/webhook` handler's GitHub branch verifies inbound
// `X-Hub-Signature-256` against it. One secret per instance, shared by every
// GitHub hook Rome registers. This app copies it into core's settings, and core
// sends that copy to Rome Cloud's GitHub gateway, which signs the GitHub App's
// deliveries with it.
//
// `composioProject` is where this app kept the Composio project pin before it
// moved to Rome's settings (`romePinStore` in `composio-project.ts`); it is
// read once, to move it.
//
// `googleWebhookSecret` signs the Gmail announcements Rome Cloud's Google
// gateway deposits for this instance, and `googleHistory` is where each
// watched mailbox's history was last read, as JSON (watch/adapters/google).
//
// `microsoftWebhookSecret` signs the Outlook notifications Rome Cloud's
// Microsoft gateway deposits for this instance, and `microsoftDelta` is where
// each watched mailbox's inbox was last read, as JSON (watch/adapters/microsoft).
export type SettingsKey =
  | "webhookSecret"
  | "webhookEndpointId"
  | "githubWebhookSecret"
  | "composioProject"
  | "googleWebhookSecret"
  | "googleHistory"
  | "microsoftWebhookSecret"
  | "microsoftDelta";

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

  /** Stores `value` only when `key` has none, and returns the value kept. When
   * two writers race, both get the first one's value. */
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
