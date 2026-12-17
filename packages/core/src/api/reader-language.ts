import {
  type AboutLanguage,
  aboutLanguageFromHeader,
  aboutLanguageOf,
} from "@rome/api-types/connection-about";
import {
  GUARDIAN_LANGUAGE_SETTING_KEY,
  type SettingsRepository,
} from "../db/repositories/settings.js";

/**
 * The language Rome writes a response's words in for its reader: the one the
 * request's `Accept-Language` asks for, which each client sets to the
 * language it shows, else the guardian's language setting, else English.
 * Traditional Chinese falls back to Simplified where a text has no
 * Traditional words, as `connection-about` picks them.
 */
export async function readerLanguage(
  acceptLanguage: string | undefined,
  settingsRepo: Pick<SettingsRepository, "get"> | undefined,
): Promise<AboutLanguage> {
  const asked = aboutLanguageFromHeader(acceptLanguage);
  if (asked) return asked;
  const stored = await settingsRepo?.get(GUARDIAN_LANGUAGE_SETTING_KEY).catch(() => null);
  return aboutLanguageOf(stored) ?? "en";
}
