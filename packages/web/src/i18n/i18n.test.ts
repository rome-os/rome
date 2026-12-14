// @rstest-environment jsdom
import { describe, expect, it, rs } from "@rstest/core";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import i18n, {
  clearExplicitAppLanguage,
  getExplicitAppLanguage,
  normalizeDetectedLanguage,
  onAppLanguageSelected,
  resources,
  selectAppLanguage,
  SUPPORTED_LANGUAGES,
} from "./index";
import { traditionalBundles } from "./zh-tw";

type Resource = Record<string, unknown>;

function flatten(obj: Resource, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      Object.assign(out, flatten(value as Resource, full));
    } else if (typeof value === "string") {
      out[full] = value;
    } else {
      throw new Error(`Unexpected value type at ${full}: ${typeof value}`);
    }
  }
  return out;
}

describe("i18n resources", () => {
  const baseLang = "en" as const;
  const baseBundles = resources[baseLang];
  const namespaces = Object.keys(baseBundles) as Array<keyof typeof baseBundles>;

  for (const ns of namespaces) {
    describe(`namespace ${String(ns)}`, () => {
      const baseKeys = Object.keys(flatten(baseBundles[ns] as Resource)).sort();

      for (const lang of SUPPORTED_LANGUAGES) {
        if (lang === baseLang) continue;

        it(`${lang} has the same keys as ${baseLang}`, () => {
          const langBundle = (resources[lang] as Record<string, Resource>)[ns as string];
          expect(langBundle, `missing namespace ${String(ns)} in ${lang}`).toBeDefined();
          const langKeys = Object.keys(flatten(langBundle)).sort();
          expect(langKeys).toEqual(baseKeys);
        });

        it(`${lang} translations are non-empty strings`, () => {
          const langBundle = (resources[lang] as Record<string, Resource>)[ns as string];
          const flat = flatten(langBundle);
          for (const [key, value] of Object.entries(flat)) {
            expect(value, `empty translation for ${String(ns)}.${key} in ${lang}`).toBeTruthy();
          }
        });
      }
    });
  }
});

describe("zh-TW locale files", () => {
  const locales = fileURLToPath(new URL("./locales/", import.meta.url));
  const files = readdirSync(`${locales}zh-CN`).filter((name) => name.endsWith(".json"));

  it("has one file for each zh-CN file", () => {
    expect(readdirSync(`${locales}zh-TW`).sort()).toEqual(files.sort());
  });

  const read = (language: string, file: string) =>
    JSON.parse(readFileSync(`${locales}${language}/${file}`, "utf8"));
  // Throws when an override's zh-CN string changed or no longer exists.
  const generated = traditionalBundles(
    Object.fromEntries(files.map((file) => [file.replace(/\.json$/, ""), read("zh-CN", file)])),
  );

  it.each(files)("%s matches what pnpm i18n:zh-TW generates", (file) => {
    expect(read("zh-TW", file), "zh-TW is stale: run `pnpm i18n:zh-TW` in packages/web").toEqual(
      generated[file.replace(/\.json$/, "")],
    );
  });
});

describe("i18n default policy", () => {
  it("prefers the last displayed language, then the system language, then falls back to en", () => {
    expect(i18n.options.fallbackLng).toEqual(["en"]);
    const detection = i18n.options.detection as {
      order: string[];
      convertDetectedLanguage?: (code: string) => string;
    };
    expect(detection.order).toEqual(["romeLocalStorage", "navigator"]);
    // Detected codes must be collapsed onto shipped languages before i18next
    // matches them — its own best-match scan skips codes it can't match, so a
    // secondary exact zh-CN would beat an unsupported primary (ja-JP) or a
    // fuzzy-matching one (en-US).
    expect(detection.convertDetectedLanguage).toBe(normalizeDetectedLanguage);
  });

  const resolutionCases: Array<[string[], string]> = [
    [["zh-CN", "zh"], "zh-CN"],
    [["zh-SG"], "zh-CN"],
    [["zh-Hans-CN", "zh-Hans", "zh"], "zh-CN"],
    [["zh-TW"], "zh-TW"],
    [["zh-HK", "zh"], "zh-TW"],
    [["zh-MO"], "zh-TW"],
    [["zh-Hant-TW", "zh-Hant"], "zh-TW"],
    [["en-US", "en"], "en"],
    [["en-GB"], "en"],
    // The primary system language wins even when a lower-priority entry is an
    // exact supported code…
    [["en-US", "zh-CN"], "en"],
    [["zh-TW", "en"], "zh-TW"],
    [["zh-CN", "zh-TW"], "zh-CN"],
    // …including when the primary is a language Rome doesn't ship: it resolves
    // to English rather than letting a secondary zh-CN take over.
    [["ja-JP", "zh-CN"], "en"],
    [["ko-KR", "zh-CN", "zh"], "en"],
    [["ja-JP", "zh-TW"], "en"],
    // Neither English nor Chinese → English.
    [["ja-JP", "ja"], "en"],
    [["fr-FR", "fr"], "en"],
    [[], "en"],
  ];

  for (const [systemLanguages, expected] of resolutionCases) {
    it(`system languages [${systemLanguages.join(", ")}] resolve to ${expected}`, () => {
      // Mirrors the runtime chain: the detector maps navigator.languages
      // through convertDetectedLanguage, then i18next picks the best supported
      // match, defaulting to fallbackLng (en).
      const detected = systemLanguages.map(normalizeDetectedLanguage);
      expect(i18n.services.languageUtils.getBestMatchFromCodes(detected)).toBe(expected);
    });
  }

  it("init completes synchronously (initImmediate:false + bundled resources)", () => {
    // If init were async, isInitialized would be false at module-import time
    // and t() would silently return keys. Resources are bundled inline so
    // there is no async work; assert the contract holds.
    expect(i18n.isInitialized).toBe(true);
  });
});

describe("i18n runtime resolution", () => {
  for (const lang of SUPPORTED_LANGUAGES) {
    it(`changeLanguage(${lang}) actually resolves to ${lang}, not a fallback`, async () => {
      await i18n.changeLanguage(lang);
      expect(i18n.resolvedLanguage).toBe(lang);
      expect(i18n.languages[0]).toBe(lang);
      const sample = i18n.t("nav.apps", { ns: "common" });
      const expected = (resources[lang].common as Record<string, Record<string, string>>).nav.apps;
      expect(sample).toBe(expected);
    });
  }
});

it("tracks only language selections in the explicit choice marker", async () => {
  clearExplicitAppLanguage();
  const selected = rs.fn();
  const unsubscribe = onAppLanguageSelected(selected);
  try {
    await i18n.changeLanguage("zh-CN");
    expect(getExplicitAppLanguage()).toBeNull();
    expect(selected).not.toHaveBeenCalled();

    selectAppLanguage("zh-CN");
    expect(getExplicitAppLanguage()).toBe("zh-CN");
    expect(selected).toHaveBeenCalledExactlyOnceWith("zh-CN");

    clearExplicitAppLanguage();
    expect(getExplicitAppLanguage()).toBeNull();
    expect(localStorage.getItem("rome.lang")).toBe("zh-CN");
  } finally {
    unsubscribe();
    clearExplicitAppLanguage();
  }
});

it("applies the selection when local storage is unavailable", () => {
  const storage = rs.spyOn(window, "localStorage", "get").mockImplementation(() => {
    throw new Error("blocked");
  });
  try {
    selectAppLanguage("en");
    expect(i18n.resolvedLanguage).toBe("en");
    expect(getExplicitAppLanguage()).toBeNull();
    expect(clearExplicitAppLanguage).not.toThrow();
  } finally {
    storage.mockRestore();
  }
});

describe("connection account-type labels", () => {
  it.each([
    ["bot", "Bot", "机器人"],
    ["officialApp", "Official app", "官方应用"],
    ["personal", "Personal account", "个人账号"],
    ["agentInbox", "Agent inbox", "Agent 邮箱"],
    ["store", "Store", "店铺"],
    ["agent", "Agent", "Agent"],
  ])("translates %s in English and Simplified Chinese", (kind, en, zhCN) => {
    const key = `connections.accountTypes.${kind}`;
    expect(i18n.t(key, { ns: "settings", lng: "en" })).toBe(en);
    expect(i18n.t(key, { ns: "settings", lng: "zh-CN" })).toBe(zhCN);
  });
});
