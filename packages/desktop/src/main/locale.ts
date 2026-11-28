import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { handleFromInstance } from "./ipc-trust";

export type DesktopLocale = "en" | "zh-Hans" | "zh-Hant" | "ja";
export type AppLocaleSource = "explicit" | "legacy";

export function parseDesktopLocale(tag: string): DesktopLocale | undefined {
  if (tag.length > 64 || !/^[a-zA-Z0-9]{1,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(tag)) return;
  const [language, variant] = tag.toLowerCase().split("-");
  if (language === "en" || language === "ja") return language;
  if (language !== "zh") return;
  if (["hant", "tw", "hk", "mo"].includes(variant)) return "zh-Hant";
  if (!variant || ["hans", "cn", "sg"].includes(variant)) return "zh-Hans";
}

export function createDesktopLocale(app: {
  getPath(name: "userData"): string;
  getPreferredSystemLanguages(): string[];
  getLocale(): string;
}) {
  const path = join(app.getPath("userData"), "app-language");
  let preference: DesktopLocale | undefined;
  try {
    preference = parseDesktopLocale(readFileSync(path, "utf8"));
  } catch {
    // A missing or unreadable preference falls back to the operating system.
  }
  const listeners = new Set<(locale: DesktopLocale) => void>();
  const systemLanguages = () => {
    const preferred = app.getPreferredSystemLanguages();
    return preferred.length ? preferred : [app.getLocale()];
  };
  const resolve = (): DesktopLocale => {
    if (preference) return preference;
    for (const tag of systemLanguages()) {
      const locale = parseDesktopLocale(tag);
      if (locale) return locale;
    }
    return "en";
  };

  const setAppPreference = (tag: string | null, source: AppLocaleSource = "explicit") => {
    const previous = resolve();
    let next = tag === null ? undefined : parseDesktopLocale(tag);
    if (source === "legacy" && next) {
      // A legacy match for Rome Web's OS fallback (ja → en, zh-Hant → zh-CN)
      // may be a backfill. A different language still carries the account's choice.
      const primary = systemLanguages()[0].toLowerCase();
      const detected = primary === "zh" || primary.startsWith("zh-") ? "zh-CN" : "en";
      if (tag === detected) next = undefined;
    }
    if (next !== preference) {
      preference = next;
      try {
        writeFileSync(path, next ?? "");
      } catch {
        // The current session can still use the preference.
      }
    }
    const current = resolve();
    if (current !== previous) for (const listener of listeners) listener(current);
  };
  const onChange = (listener: (locale: DesktopLocale) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return { resolve, setAppPreference, onChange };
}

export type DesktopLocaleSource = Pick<
  ReturnType<typeof createDesktopLocale>,
  "resolve" | "onChange"
>;

const appLanguage = z.string().min(1).max(64).nullable();
const appLocaleSource = z.enum(["explicit", "legacy"]).default("explicit");

export function registerLocaleHandler(
  instanceOrigin: () => string | null,
  setAppPreference: ReturnType<typeof createDesktopLocale>["setAppPreference"],
): void {
  handleFromInstance("locale:setAppPreference", instanceOrigin, (_event, value, source) => {
    setAppPreference(appLanguage.parse(value), appLocaleSource.parse(source));
  });
}
