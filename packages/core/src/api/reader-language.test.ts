import { describe, expect, it } from "@rstest/core";
import {
  accountAbout,
  aboutLanguageFromHeader,
  composioAbout,
  kindAbout,
  withAbout,
} from "@rome/api-types/connection-about";
import type { KindEntry } from "@rome/api-types/connection-kinds";
import { readerLanguage } from "./reader-language.js";

const settings = (language: unknown) => ({ get: async () => language }) as never;

describe("aboutLanguageFromHeader", () => {
  it("takes the first language Rome writes, by weight", () => {
    expect(aboutLanguageFromHeader("fr-FR,fr;q=0.9,zh-CN;q=0.8,en;q=0.7")).toBe("zh-CN");
    expect(aboutLanguageFromHeader("en;q=0.5,zh-TW")).toBe("zh-TW");
    expect(aboutLanguageFromHeader("en-US,en;q=0.9")).toBe("en");
  });

  it("reads Traditional Chinese from its script or region", () => {
    expect(aboutLanguageFromHeader("zh-Hant-TW")).toBe("zh-TW");
    expect(aboutLanguageFromHeader("zh-HK")).toBe("zh-TW");
    expect(aboutLanguageFromHeader("zh-Hans-US")).toBe("zh-CN");
    expect(aboutLanguageFromHeader("zh-Hans-HK")).toBe("zh-CN");
    expect(aboutLanguageFromHeader("zh")).toBe("zh-CN");
  });

  it("names none for a header without a language Rome writes", () => {
    expect(aboutLanguageFromHeader(undefined)).toBeNull();
    expect(aboutLanguageFromHeader("")).toBeNull();
    expect(aboutLanguageFromHeader("fr, de;q=0.5, *")).toBeNull();
    expect(aboutLanguageFromHeader("zh-CN;q=0")).toBeNull();
  });
});

describe("readerLanguage", () => {
  it("follows the request over the guardian's language", async () => {
    expect(await readerLanguage("en", settings("zh-CN"))).toBe("en");
  });

  it("falls back to the guardian's language, then English", async () => {
    expect(await readerLanguage("fr", settings("zh-TW"))).toBe("zh-TW");
    expect(await readerLanguage(undefined, settings("zh-CN"))).toBe("zh-CN");
    expect(await readerLanguage(undefined, settings(null))).toBe("en");
    expect(await readerLanguage(undefined, settings("ja"))).toBe("en");
    expect(await readerLanguage(undefined, undefined)).toBe("en");
  });
});

describe("connection about", () => {
  it("writes a kind's lines and note in the reader's language", () => {
    expect(kindAbout("google", "en")?.lines).toHaveLength(3);
    expect(kindAbout("google", "zh-CN")?.note).toContain("Rome 不会修改");
    expect(kindAbout("google", "zh-TW")?.note).toContain("Rome 不會修改");
    expect(kindAbout("composio:notion", "en")).toBeUndefined();
    expect(kindAbout("constructor", "en")).toBeUndefined();
    expect(composioAbout("zh-CN").lines).toEqual(["通过你在 Composio 上连接的第三方应用执行操作"]);
  });

  it("names a bot's account once it has a name", () => {
    expect(kindAbout("discord", "en")?.lines[0]).toBe(
      "Reply when people message this account in your servers",
    );
    expect(accountAbout("discord", { name: "Rome", handle: "@rome" }, "en")?.lines[0]).toBe(
      "Reply when people message Rome in your servers",
    );
    expect(kindAbout("telegram", "zh-CN")?.lines[0]).toBe("有人给这个账号发消息时自动回复");
    expect(accountAbout("telegram", { name: null, handle: "@rome_bot" }, "zh-CN")?.lines[0]).toBe(
      "有人给 @rome_bot 发消息时自动回复",
    );
    expect(accountAbout("telegram", { name: null, handle: null }, "en")).toBeUndefined();
    expect(accountAbout("google", { name: "Eric", handle: "e@x.com" }, "en")).toBeUndefined();
  });

  it("writes it on every kind, other way and account", () => {
    const account = { id: "c1", name: null, handle: "@bot", status: { state: "working" } } as const;
    const kinds: KindEntry[] = [
      {
        kind: "github_app",
        name: "GitHub",
        icon: { url: null },
        origin: "rome",
        status: null,
        connect: null,
        accounts: [],
        otherWays: [
          {
            kind: "github",
            name: "GitHub (whole account)",
            icon: { url: null },
            origin: "rome",
            status: null,
            connect: null,
            accounts: [],
          },
        ],
      },
      {
        kind: "telegram",
        name: "Telegram",
        icon: { url: null },
        origin: "rome",
        status: { state: "working" },
        connect: null,
        accounts: [account],
      },
    ];
    const [github, telegram] = withAbout(kinds, "en");
    expect(github?.about?.lines[0]).toContain("Rome's GitHub App");
    expect(github?.otherWays?.[0]?.about?.lines[0]).toContain("your repositories");
    expect(telegram?.about?.lines[0]).toBe("Reply when people message this account");
    expect(telegram?.accounts[0]?.about?.lines[0]).toBe("Reply when people message @bot");
  });
});
