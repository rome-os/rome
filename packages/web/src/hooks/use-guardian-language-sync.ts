import { useCallback, useEffect, useRef } from "react";
import i18n, {
  clearExplicitAppLanguage,
  getExplicitAppLanguage,
  isSupportedLanguage,
  normalizeDetectedLanguage,
  onAppLanguageSelected,
  type SupportedLanguage,
} from "@/i18n";
import { saveSettings } from "@/lib/chat-api";
import { useInvalidateSettings, useSettings } from "@/hooks/use-settings";
import { syncDesktopLocale } from "@/lib/electron-shell";

const GUARDIAN_LANGUAGE_SETTING_KEY = "guardianLanguage";
const GUARDIAN_LANGUAGE_SOURCE_SETTING_KEY = "guardianLanguageSource";

export function useGuardianLanguageSync({
  saveBeforeLoad = false,
}: {
  saveBeforeLoad?: boolean;
} = {}) {
  // The account language also controls server-generated channel notices.
  const { data: settings, isSuccess: settingsLoaded, refetch: refetchSettings } = useSettings();
  const invalidateSettings = useInvalidateSettings();
  const refetchStandaloneSettings = useCallback(
    () => invalidateSettings({ cancelInFlight: true }),
    [invalidateSettings],
  );
  const refreshSavedSettings = saveBeforeLoad ? refetchStandaloneSettings : refetchSettings;
  const canSaveSelection = saveBeforeLoad || settings !== undefined;
  const languageWrite = useRef<Promise<void> | null>(null);
  const storedLanguage = settings?.[GUARDIAN_LANGUAGE_SETTING_KEY];
  const accountLanguage = typeof storedLanguage === "string" ? storedLanguage.trim() : "";
  const accountSource = settings?.[GUARDIAN_LANGUAGE_SOURCE_SETTING_KEY];
  const persistLanguage = useCallback(
    (language: SupportedLanguage, source: "explicit" | "auto") => {
      // A delayed backfill or earlier click must finish before the latest choice is saved.
      const write = (languageWrite.current ?? Promise.resolve()).then(async () => {
        const saved = await saveSettings({
          [GUARDIAN_LANGUAGE_SETTING_KEY]: language,
          [GUARDIAN_LANGUAGE_SOURCE_SETTING_KEY]: source,
        }).catch(() => false);
        if (
          saved &&
          languageWrite.current === write &&
          source === "explicit" &&
          getExplicitAppLanguage() === language
        ) {
          clearExplicitAppLanguage();
        }
        try {
          if (saved) await refreshSavedSettings();
        } finally {
          if (languageWrite.current === write) languageWrite.current = null;
        }
      });
      languageWrite.current = write;
    },
    [refreshSavedSettings],
  );

  useEffect(() => {
    if (!settingsLoaded || languageWrite.current) return;
    const explicitLocal = getExplicitAppLanguage();
    const useLocal = explicitLocal && (!accountLanguage || accountSource !== "explicit");
    const detected =
      typeof navigator !== "undefined" ? normalizeDetectedLanguage(navigator.language) : undefined;
    // Rome once detected a Traditional Chinese system as zh-CN. A language not
    // chosen explicitly follows the system again now that zh-TW ships.
    const redetected =
      !useLocal &&
      accountSource !== "explicit" &&
      accountLanguage === "zh-CN" &&
      detected === "zh-TW";
    const language = useLocal ? explicitLocal : redetected ? detected : accountLanguage;
    if (isSupportedLanguage(language) && language !== i18n.resolvedLanguage) {
      void i18n.changeLanguage(language);
    }
    if (useLocal) {
      void syncDesktopLocale(explicitLocal);
      persistLanguage(explicitLocal, "explicit");
    } else if (accountLanguage && accountSource === "explicit") {
      clearExplicitAppLanguage();
      void syncDesktopLocale(accountLanguage);
    } else if (redetected) {
      void syncDesktopLocale(null);
      persistLanguage(detected, "auto");
    } else if (accountLanguage && accountSource !== "auto") {
      void syncDesktopLocale(accountLanguage === detected ? null : accountLanguage);
    } else {
      void syncDesktopLocale(null);
      const current = i18n.resolvedLanguage ?? i18n.language;
      if (!accountLanguage && isSupportedLanguage(current)) {
        persistLanguage(current, "auto");
      }
    }
  }, [settingsLoaded, accountLanguage, accountSource, persistLanguage]);

  useEffect(() => {
    if (canSaveSelection) {
      return onAppLanguageSelected((language) => persistLanguage(language, "explicit"));
    }
  }, [canSaveSelection, persistLanguage]);
}
