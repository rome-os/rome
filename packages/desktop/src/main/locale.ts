import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BrowserWindow } from "electron";
import { z } from "zod";
import { handleFromInstance, handleTrusted, isTrustedSender } from "./ipc-trust";

export type DesktopLocale = "en" | "zh-Hans" | "zh-Hant" | "ja";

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

  const setAppPreference = (tag: string | null) => {
    const previous = resolve();
    const next = tag === null ? undefined : parseDesktopLocale(tag);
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

export function registerLocaleHandler(
  instanceOrigin: () => string | null,
  setAppPreference: ReturnType<typeof createDesktopLocale>["setAppPreference"],
): void {
  // The sign-in guide's language picker, before any Rome is open.
  handleTrusted("locale:set", (_event, value) => {
    setAppPreference(appLanguage.parse(value));
  });
  handleFromInstance("locale:setAppPreference", instanceOrigin, (_event, value) => {
    setAppPreference(appLanguage.parse(value));
  });
}

export function registerDesktopLocaleHandlers(locale: DesktopLocaleSource): void {
  handleTrusted("locale:get", locale.resolve);
  locale.onChange((value) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && isTrustedSender({ senderFrame: win.webContents.mainFrame })) {
        win.webContents.send("locale:changed", value);
      }
    }
  });
}
