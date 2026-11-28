import { readFileSync, writeFileSync } from "node:fs";
import { beforeEach, expect, it, rs } from "@rstest/core";
import { createDesktopLocale, parseDesktopLocale } from "./locale";

rs.mock("node:fs", () => ({ readFileSync: rs.fn(), writeFileSync: rs.fn() }));
rs.mock("electron", () => ({}));

const app = {
  getPath: () => "/user-data",
  getPreferredSystemLanguages: rs.fn(() => ["de-DE", "ja-JP", "en-US"]),
  getLocale: rs.fn(() => "zh-HK"),
};

beforeEach(() => {
  rs.mocked(readFileSync)
    .mockReset()
    .mockImplementation(() => {
      throw new Error("missing file");
    });
  rs.mocked(writeFileSync).mockReset();
});

it.each([
  ["EN-GB", "en"],
  ["ja-JP", "ja"],
  ["zh", "zh-Hans"],
  ["zh-Hans-SG", "zh-Hans"],
  ["zh-CN", "zh-Hans"],
  ["zh-SG", "zh-Hans"],
  ["zh-Hant", "zh-Hant"],
  ["zh-TW", "zh-Hant"],
  ["zh-HK", "zh-Hant"],
  ["zh-MO", "zh-Hant"],
  ["zh-Latn", undefined],
  ["ja_JP", undefined],
  ["en--US", undefined],
  ["en-英", undefined],
  ["en-123456789", undefined],
  [`en-${"abcdefg-".repeat(9)}US`, undefined],
])("matches the native language parser for %s", (tag, expected) => {
  expect(parseDesktopLocale(tag)).toBe(expected);
});

it("prefers persisted app language, then system languages in order", () => {
  const locale = createDesktopLocale(app);
  expect(locale.resolve()).toBe("ja");
  locale.setAppPreference("zh-TW");
  expect(writeFileSync).toHaveBeenCalledWith("/user-data/app-language", "zh-Hant");
  rs.mocked(readFileSync).mockReturnValue("zh-Hant");
  expect(createDesktopLocale(app).resolve()).toBe("zh-Hant");
});

it("uses getLocale if the preferred list is empty and English if none are supported", () => {
  expect(createDesktopLocale({ ...app, getPreferredSystemLanguages: () => [] }).resolve()).toBe(
    "zh-Hant",
  );
  expect(
    createDesktopLocale({ ...app, getPreferredSystemLanguages: () => ["fr-CA"] }).resolve(),
  ).toBe("en");
});

it.each([
  ["ja-JP", "en", "legacy", "ja", ""],
  ["zh-Hant", "zh-CN", "legacy", "zh-Hant", ""],
  ["en-US", "en", "legacy", "en", ""],
  ["zh-Hans", "zh-CN", "legacy", "zh-Hans", ""],
  ["en-US", "zh-CN", "legacy", "zh-Hans", "zh-Hans"],
  ["ja-JP", "zh-CN", "legacy", "zh-Hans", "zh-Hans"],
  ["zh-Hans", "en", "legacy", "en", "en"],
  ["zh-Hant", "en", "legacy", "en", "en"],
  ["ja-JP", "en", "explicit", "en", "en"],
  ["zh-Hant", "zh-CN", "explicit", "zh-Hans", "zh-Hans"],
] as const)("resolves %s with %s from %s to %s", (system, language, source, resolved, saved) => {
  rs.mocked(readFileSync).mockReturnValue("ja");
  const locale = createDesktopLocale({ ...app, getPreferredSystemLanguages: () => [system] });
  locale.setAppPreference(language, source);
  expect(locale.resolve()).toBe(resolved);
  expect(writeFileSync).toHaveBeenCalledExactlyOnceWith("/user-data/app-language", saved);
});

it("uses the primary OS language for legacy backfill detection", () => {
  const locale = createDesktopLocale({
    ...app,
    getPreferredSystemLanguages: () => ["fr-CA", "zh-Hant"],
  });
  locale.setAppPreference("en", "legacy");
  expect(locale.resolve()).toBe("zh-Hant");
  expect(writeFileSync).not.toHaveBeenCalled();
});

it("updates the current session through a write failure and only emits effective changes", () => {
  rs.mocked(writeFileSync).mockImplementation(() => {
    throw new Error("read only");
  });
  const locale = createDesktopLocale(app);
  const listener = rs.fn();
  const off = locale.onChange(listener);
  locale.setAppPreference("ja-JP");
  expect(listener).not.toHaveBeenCalled();
  locale.setAppPreference("en-AU");
  expect(locale.resolve()).toBe("en");
  locale.setAppPreference(null);
  expect(locale.resolve()).toBe("ja");
  expect(listener.mock.calls).toEqual([["en"], ["ja"]]);
  expect(writeFileSync).toHaveBeenLastCalledWith("/user-data/app-language", "");
  off();
  locale.setAppPreference("zh-CN");
  expect(listener).toHaveBeenCalledTimes(2);
});
