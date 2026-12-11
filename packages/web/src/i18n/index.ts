import i18n from "i18next";
import LanguageDetector from "i18next-browser-languagedetector";
import { syncDesktopLocale } from "@/lib/electron-shell";
import { readStored, writeStored } from "@/lib/stored-preference";
import { initReactI18next } from "react-i18next";

import enActivity from "./locales/en/activity.json";
import enApps from "./locales/en/apps.json";
import enAuth from "./locales/en/auth.json";
import enChat from "./locales/en/chat.json";
import enCommon from "./locales/en/common.json";
import enRoutines from "./locales/en/routines.json";
import enFiles from "./locales/en/files.json";
import enOnboard from "./locales/en/onboard.json";
import enSettings from "./locales/en/settings.json";
import zhActivity from "./locales/zh-CN/activity.json";
import zhApps from "./locales/zh-CN/apps.json";
import zhAuth from "./locales/zh-CN/auth.json";
import zhChat from "./locales/zh-CN/chat.json";
import zhCommon from "./locales/zh-CN/common.json";
import zhRoutines from "./locales/zh-CN/routines.json";
import zhFiles from "./locales/zh-CN/files.json";
import zhOnboard from "./locales/zh-CN/onboard.json";
import zhSettings from "./locales/zh-CN/settings.json";
import twActivity from "./locales/zh-TW/activity.json";
import twApps from "./locales/zh-TW/apps.json";
import twAuth from "./locales/zh-TW/auth.json";
import twChat from "./locales/zh-TW/chat.json";
import twCommon from "./locales/zh-TW/common.json";
import twRoutines from "./locales/zh-TW/routines.json";
import twFiles from "./locales/zh-TW/files.json";
import twOnboard from "./locales/zh-TW/onboard.json";
import twSettings from "./locales/zh-TW/settings.json";

export const SUPPORTED_LANGUAGES = ["en", "zh-CN", "zh-TW"] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];
const EXPLICIT_LANGUAGE_KEY = "rome.lang.explicit";
const LANGUAGE_CACHE_KEY = "rome.lang";
const LANGUAGE_CACHE_DETECTOR = "romeLocalStorage";
const languageSelectionListeners = new Set<(language: SupportedLanguage) => void>();

export function isSupportedLanguage(language: unknown): language is SupportedLanguage {
  return (
    typeof language === "string" && (SUPPORTED_LANGUAGES as readonly string[]).includes(language)
  );
}

export function getExplicitAppLanguage(): SupportedLanguage | null {
  const language = readStored(EXPLICIT_LANGUAGE_KEY);
  return isSupportedLanguage(language) ? language : null;
}

export function clearExplicitAppLanguage(): void {
  writeStored(EXPLICIT_LANGUAGE_KEY, null);
}

export function onAppLanguageSelected(listener: (language: SupportedLanguage) => void): () => void {
  languageSelectionListeners.add(listener);
  return () => {
    languageSelectionListeners.delete(listener);
  };
}

// The locale handed to embedded apps via their bootstrap `shell.locale`. It must
// track the *Rome* language the guardian picked (driven by the i18n detector /
// the in-app language picker), NOT `navigator.language` — the OS/browser locale
// can diverge from the chosen app language, which would e.g. show an app in
// Chinese while Rome is set to English. Resolves to a SUPPORTED_LANGUAGES value.
export function getActiveLocale(): string {
  return i18n.resolvedLanguage || i18n.language || "en";
}

export function selectAppLanguage(language: string): void {
  if (!isSupportedLanguage(language)) return;
  writeStored(EXPLICIT_LANGUAGE_KEY, language);
  void syncDesktopLocale(language);
  void i18n.changeLanguage(language);
  for (const listener of languageSelectionListeners) listener(language);
}

// Native-script labels for the picker.
export const LANGUAGE_LABELS: Record<SupportedLanguage, string> = {
  en: "English",
  "zh-CN": "简体中文",
  "zh-TW": "繁體中文",
};

// Maps a detected BCP-47 code onto the language Rome ships for it: Traditional
// Chinese (zh-Hant, zh-TW, zh-HK, zh-MO) → zh-TW, any other Chinese → zh-CN,
// everything else → en, as the Mac app reads them.
// Collapsing every code to a shipped language keeps the guardian's primary
// system language in charge — i18next's own best-match scan skips codes it
// can't match, so a secondary zh-CN would otherwise beat an unsupported primary
// (ja-JP) or a fuzzy-matching one (en-US).
export function normalizeDetectedLanguage(code: string): SupportedLanguage {
  const [language, variant] = code.toLowerCase().split("-");
  if (language !== "zh") return "en";
  return ["hant", "tw", "hk", "mo"].includes(variant ?? "") ? "zh-TW" : "zh-CN";
}

export const resources = {
  en: {
    common: enCommon,
    settings: enSettings,
    auth: enAuth,
    activity: enActivity,
    routines: enRoutines,
    chat: enChat,
    apps: enApps,
    files: enFiles,
    onboard: enOnboard,
  },
  "zh-CN": {
    common: zhCommon,
    settings: zhSettings,
    auth: zhAuth,
    activity: zhActivity,
    routines: zhRoutines,
    chat: zhChat,
    apps: zhApps,
    files: zhFiles,
    onboard: zhOnboard,
  },
  "zh-TW": {
    common: twCommon,
    settings: twSettings,
    auth: twAuth,
    activity: twActivity,
    routines: twRoutines,
    chat: twChat,
    apps: twApps,
    files: twFiles,
    onboard: twOnboard,
  },
} as const;

const detector = new LanguageDetector();
detector.addDetector({
  name: LANGUAGE_CACHE_DETECTOR,
  lookup: () => readStored(LANGUAGE_CACHE_KEY) ?? undefined,
  cacheUserLanguage: (language) => writeStored(LANGUAGE_CACHE_KEY, language),
});

i18n
  .use(detector)
  .use(initReactI18next)
  .init({
    resources,
    fallbackLng: "en",
    supportedLngs: SUPPORTED_LANGUAGES,
    defaultNS: "common",
    ns: Object.keys(resources.en),
    interpolation: { escapeValue: false },
    detection: {
      // Reuse the last displayed language so a reload starts in the same language.
      order: [LANGUAGE_CACHE_DETECTOR, "navigator"],
      caches: [LANGUAGE_CACHE_DETECTOR],
      convertDetectedLanguage: normalizeDetectedLanguage,
    },
    returnNull: false,
    // Resources are bundled inline, so there is no async work to wait on —
    // initAsync:false makes init complete synchronously instead of on the
    // next tick, so importers can call t() right away without awaiting.
    initAsync: false,
  });

if (typeof document !== "undefined") {
  const sync = (lng: string) => {
    document.documentElement.lang = lng;
    document.documentElement.dir = i18n.dir(lng);
  };
  sync(i18n.language || "en");
  i18n.on("languageChanged", sync);
}

export default i18n;
