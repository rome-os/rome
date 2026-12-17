import { eq } from "drizzle-orm";
import { settings } from "../schema.js";
import type { DrizzleDb } from "../index.js";

export const GUARDIAN_LANGUAGE_SETTING_KEY = "guardianLanguage";
export const GUARDIAN_LANGUAGE_SOURCE_SETTING_KEY = "guardianLanguageSource";

export class SettingsRepository {
  constructor(private db: DrizzleDb) {}

  async get<T = unknown>(key: string): Promise<T | null> {
    const rows = await this.db.select().from(settings).where(eq(settings.key, key));
    if (rows.length === 0) return null;
    return rows[0].value as T;
  }

  // One atomic upsert rather than a read-then-branch: two concurrent writers to
  // the same key would both observe an empty read and race into a duplicate
  // insert on the `settings.key` primary key.
  async set(key: string, value: unknown): Promise<void> {
    const now = new Date();
    await this.db
      .insert(settings)
      .values({ key, value, updatedAt: now })
      .onConflictDoUpdate({
        target: settings.key,
        set: { value, updatedAt: now },
      });
  }

  /** Store `value` only when `key` holds nothing yet; a stored value stays. */
  async setIfAbsent(key: string, value: unknown): Promise<void> {
    await this.db
      .insert(settings)
      .values({ key, value, updatedAt: new Date() })
      .onConflictDoNothing({ target: settings.key });
  }

  /**
   * An automatic language (one the dashboard detected) never replaces an
   * explicit choice, but it may replace an earlier detection, such as a
   * Traditional Chinese system once detected as zh-CN.
   */
  async setGuardianLanguage(language: string, source: "auto" | "explicit"): Promise<void> {
    // Take the write lock before reading the stored choice and commit both keys together.
    this.db.transaction(
      (tx) => {
        if (source === "auto") {
          const read = (key: string) =>
            tx.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get()
              ?.value;
          const stored = read(GUARDIAN_LANGUAGE_SETTING_KEY);
          const chosen = read(GUARDIAN_LANGUAGE_SOURCE_SETTING_KEY) === "explicit";
          if (typeof stored === "string" && stored.trim() && chosen) return;
        }

        const updatedAt = new Date();
        for (const [key, value] of [
          [GUARDIAN_LANGUAGE_SETTING_KEY, language],
          [GUARDIAN_LANGUAGE_SOURCE_SETTING_KEY, source],
        ]) {
          tx.insert(settings)
            .values({ key, value, updatedAt })
            .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt } })
            .run();
        }
      },
      { behavior: "immediate" },
    );
  }

  /**
   * Stores `change(stored)` under `key`, where `stored` is the value there now
   * or null. The read and the write commit together, so a concurrent update of
   * the same key is never lost. `change` must not do I/O. Returns the stored value.
   */
  update<T>(key: string, change: (stored: unknown) => T): T {
    return this.db.transaction(
      (tx) => {
        const stored =
          tx.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get()
            ?.value ?? null;
        const value = change(stored);
        const updatedAt = new Date();
        tx.insert(settings)
          .values({ key, value, updatedAt })
          .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt } })
          .run();
        return value;
      },
      { behavior: "immediate" },
    );
  }

  async delete(key: string): Promise<void> {
    await this.db.delete(settings).where(eq(settings.key, key));
  }

  async getAll(): Promise<Record<string, unknown>> {
    const rows = await this.db.select().from(settings);
    const result: Record<string, unknown> = {};
    for (const row of rows) {
      result[row.key] = row.value;
    }
    return result;
  }
}

export function createSettingsRepository(db: DrizzleDb) {
  return new SettingsRepository(db);
}
