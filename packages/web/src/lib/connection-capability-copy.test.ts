import { describe, expect, it } from "@rstest/core";
import enSettings from "@/i18n/locales/en/settings.json";
import zhSettings from "@/i18n/locales/zh-CN/settings.json";
import type { ConnectionSlot, SlotKey } from "@/lib/connection-cards";
import { slotCardCopy } from "./connection-capability-copy";

function slot(key: SlotKey, overrides: Partial<ConnectionSlot> = {}): ConnectionSlot {
  return {
    key,
    connectionId: null,
    grant: null,
    state: "unauthorized",
    display: null,
    identity: null,
    ...overrides,
  };
}

/** Resolve a dotted i18n key against a bundle, so the test asserts the key the
 * seam emits actually exists in the settings namespace. */
function lookup(bundle: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>((acc, part) => {
    if (acc && typeof acc === "object") return (acc as Record<string, unknown>)[part];
    return undefined;
  }, bundle);
}

describe("slotCardCopy", () => {
  it("gives the Telegram bot slot its fallback title before the identity is known, and none after", () => {
    const before = slotCardCopy("telegram", slot("bot"), false);
    expect(before.title).toEqual({ key: "connections.cards.telegram.bot.titleFallback" });
    expect(before.subtitle).toEqual({ key: "connections.cards.telegram.bot.subtitle" });
    // The connected @identity is the card title, supplied by the caller.
    expect(slotCardCopy("telegram", slot("bot"), true).title).toBeNull();
  });

  it("shows what core says the slot does, and nothing of its own", () => {
    const about = { lines: ["Reply when people message @rome", "Start a task"], note: "Lock" };
    const copy = slotCardCopy("telegram_user", slot("bot", { about }), false);
    expect(copy.title).toEqual({ key: "connections.cards.telegram_user.bot.title" });
    expect(copy.bullets).toEqual(about.lines);
    expect(copy.privacyNote).toBe("Lock");

    const bare = slotCardCopy("github", slot("user"), false);
    expect(bare.bullets).toEqual([]);
    expect(bare.privacyNote).toBeNull();
  });

  it("emits every card key it resolves in both the en and zh bundles", () => {
    const cases: Array<[string, ConnectionSlot, boolean]> = [
      ["telegram", slot("bot", { identity: "@bot" }), true],
      ["telegram", slot("bot"), false],
      ["telegram_user", slot("bot"), false],
      ["whatsapp", slot("bot"), false],
      ["discord", slot("bot", { identity: "@dbot" }), true],
      ["discord", slot("bot"), false],
      ["feishu", slot("bot"), false],
      ["email", slot("bot"), false],
      ["github", slot("user"), false],
      ["google", slot("user"), false],
      ["microsoft", slot("user"), false],
      ["shopify", slot("user"), false],
      ["composio", slot("user"), false],
    ];
    for (const [service, s, known] of cases) {
      const copy = slotCardCopy(service, s, known);
      const keys = [copy.title?.key, copy.subtitle?.key].filter((k): k is string => Boolean(k));
      for (const key of keys) {
        expect(lookup(enSettings, key), `missing en copy for ${key}`).toBeTypeOf("string");
        expect(lookup(zhSettings, key), `missing zh copy for ${key}`).toBeTypeOf("string");
      }
    }
  });
});
