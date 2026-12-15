import { describe, expect, it } from "@rstest/core";
import type { ConnectionIntro, ConnectionSuggestion } from "@rome/api-types/connection-suggestions";
import { checkWidgetUi } from "@rome/api-types/chat";
import { GUARDIAN_OWNER } from "../webchat/owner.js";
import type { ConciergeFollowing } from "./following.js";
import {
  type ConnectedAccount,
  ConnectionSuggestions,
  SUGGESTION_CARD_PREFIX,
  SUGGESTION_EVENTS,
  type StoredOffer,
} from "./suggestions.js";

const gmail: ConnectionSuggestion = {
  id: "gmail.inbox",
  title: { en: "Watch my inbox", "zh-CN": "帮我看收件箱" },
  note: {
    en: "Important mail at once, the rest at {digestTimes}.",
    "zh-CN": "其余的 {digestTimes} 汇总。",
  },
  follow: {
    choices: [
      { delivery: "now", label: { en: "At once", "zh-CN": "马上" }, preselected: true },
      { delivery: "digest", label: { en: "In the digest", "zh-CN": "汇总" }, preselected: false },
    ],
  },
};

const intro: ConnectionIntro = {
  examples: [
    { en: "Message @{handle} in Telegram", "zh-CN": "在 Telegram 里私聊 @{handle}" },
    { en: "Remind me at 9", "zh-CN": "9 点提醒我" },
  ],
};

const health: ConnectionSuggestion = {
  id: "apple_health.daily_summary",
  title: { en: "Daily health summary" },
  note: { en: "Every morning at 9." },
  schedule: {
    name: { en: "Daily health summary" },
    brief: "Sum up my health.",
    at: "09:00",
    report: "every_run",
  },
};

function setup(
  options: {
    status?: "ready" | "waiting" | "none";
    following?: boolean;
    language?: string;
    /** Real waits, in milliseconds, for a test of what happens while posting takes long. */
    waits?: { tell: number; ready: number; poll: number };
  } = {},
) {
  const settings = new Map<string, unknown>();
  const said: [string, Record<string, unknown>][] = [];
  const rewritten = new Map<string, Record<string, unknown>[]>();
  const turns: [string, string][] = [];
  const told: [string, string, string | undefined][] = [];
  const follows: [Record<string, unknown>, string][] = [];
  const scheduled: Record<string, unknown>[] = [];
  const connected = { now: true };
  /** Which chat is whose live dashboard Concierge chat. */
  const chats = new Map([
    ["main", GUARDIAN_OWNER],
    ["topic", GUARDIAN_OWNER],
    ["visitor-main", "visitor:ann"],
  ]);
  const status = { current: options.status ?? "ready" };
  const following = {
    sourceStatus: async () => status.current,
    isFollowing: async () => options.following === true,
    rules: async () => ({ digestTimes: ["09:00", "18:00"], quietHours: null }),
    follow: async (change: Record<string, unknown>, owner: string) => {
      follows.push([change, owner]);
      return {};
    },
  } as unknown as ConciergeFollowing;
  const suggestions = new ConnectionSuggestions({
    service: {
      ownerOfLiveChat: async (chatId: string) => chats.get(chatId) ?? null,
      ensureChatId: async (owner: string) => (owner === GUARDIAN_OWNER ? "main" : "visitor-main"),
      language: async () => options.language ?? null,
      sayAsRome: async (chatId: string, part: Record<string, unknown>) => {
        said.push([chatId, part]);
        return `m${said.length}`;
      },
      serviceConnected: (chatId: string, service: string, shown?: string) =>
        void told.push([chatId, service, shown]),
      runSystemTurn: async (chatId: string, prompt: string) => {
        turns.push([chatId, prompt]);
        return true;
      },
      startScheduledTask: async (input: Record<string, unknown>) => {
        scheduled.push(input);
        return "task-1";
      },
    } as never,
    following: () => following,
    settings: {
      get: (async (key: string) => settings.get(key) ?? null) as never,
      set: async (key: string, value: unknown) => void settings.set(key, value),
    },
    webchatRepo: {
      updateMessageContent: async (id: string, content: string) => {
        rewritten.set(id, JSON.parse(content));
        return true;
      },
    },
    stillConnected: async () => connected.now,
    sleep: options.waits
      ? (ms: number) =>
          new Promise((resolve) => setTimeout(resolve, Math.min(ms, options.waits!.poll)))
      : async () => {},
    readyWaitMs: options.waits?.ready ?? 0,
    ...(options.waits ? { tellWaitMs: options.waits.tell } : {}),
  });
  const offers = () =>
    (settings.get("connectionSuggestions") as { offers?: StoredOffer[] } | undefined)?.offers ?? [];
  return {
    suggestions,
    said,
    rewritten,
    turns,
    told,
    follows,
    scheduled,
    connected,
    offers,
    status,
  };
}

const gmailAccount = (more: Partial<ConnectedAccount> = {}): ConnectedAccount => ({
  kind: "google",
  label: "Gmail",
  accountKey: "google:me@example.com",
  suggestion: gmail,
  intro,
  ...more,
});

/** The card's text components, in order. */
const texts = (part: Record<string, unknown>) =>
  ((part.ui as { components: { component: string; text?: unknown }[] }).components ?? [])
    .filter((c) => c.component === "Text")
    .map((c) => c.text);

describe("a connected account", () => {
  it("posts its suggestion as a card every reader can draw, in the chat Connect was pressed in", async () => {
    const s = setup({ language: "zh-CN" });
    expect(await s.suggestions.connected(gmailAccount({ fromChat: "topic" }))).toBe("card");
    expect(s.said).toHaveLength(1);
    const [chatId, part] = s.said[0]!;
    expect(chatId).toBe("topic");
    expect(part).toMatchObject({ type: "widget", appId: "core" });
    expect(String(part.toolUseId).startsWith(SUGGESTION_CARD_PREFIX)).toBe(true);
    // Not waited on by any agent, and drawable as such.
    expect(checkWidgetUi(part.ui, {}, { waits: false })).toEqual([]);
    // What to say later waits until it is turned on.
    expect(texts(part)).toEqual(["Gmail 已连接", "其余的 09:00 和 18:00 汇总。", "不用了", "开启"]);
    // Only what is preselected starts picked.
    expect((part.ui as { data: unknown }).data).toEqual({ picked: ["now"] });
    // The Concierge in that chat hears of it, with what Rome showed.
    expect(s.told).toEqual([["topic", "google", "card"]]);
  });

  it("posts to the person's main chat when Connect was pressed in no chat of theirs", async () => {
    const s = setup();
    await s.suggestions.connected(gmailAccount({ fromChat: "visitor-main" }));
    expect(s.said.map(([chat]) => chat)).toEqual(["main"]);
    // The chat is another person's: nothing is told there.
    expect(s.told).toEqual([]);
  });

  it("sends the intro instead when the source is already followed", async () => {
    const s = setup({ following: true });
    expect(await s.suggestions.connected(gmailAccount())).toBe("intro");
    expect(s.said[0]?.[1]).toEqual({
      type: "text",
      content: 'Gmail is connected. You can say:\n- "Message in Telegram"\n- "Remind me at 9"',
    });
  });

  it("sends the intro once the source is not ready in time", async () => {
    const s = setup({ status: "waiting" });
    expect(await s.suggestions.connected(gmailAccount())).toBe("intro");
  });

  it("fills the account into an intro's examples", async () => {
    const s = setup();
    await s.suggestions.connected({
      kind: "telegram",
      label: "Telegram bot",
      accountKey: "telegram:42",
      account: "@rome_bot",
      intro,
    });
    expect(s.said[0]?.[1]).toMatchObject({
      content:
        'Telegram bot is connected. You can say:\n- "Message @rome_bot in Telegram"\n- "Remind me at 9"',
    });
  });

  it("offers each account once per person, and nothing for a kind that declares nothing", async () => {
    const s = setup();
    await s.suggestions.connected(gmailAccount());
    expect(await s.suggestions.connected(gmailAccount({ fromChat: "topic" }))).toBe("none");
    // A reconnect from a chat still lets the Concierge there go on.
    expect(s.told).toEqual([["topic", "google", "none"]]);
    expect(await s.suggestions.connected({ kind: "x", label: "X", accountKey: "x:1" })).toBe(
      "none",
    );
    expect(s.said).toHaveLength(1);
    // Another account of the kind is offered again.
    expect(
      await s.suggestions.connected(gmailAccount({ accountKey: "google:other@example.com" })),
    ).toBe("card");
  });

  it("gives a device's capability to the guardian alone", async () => {
    const s = setup();
    await s.suggestions.connected({
      kind: "apple_health",
      label: "Apple Health",
      accountKey: "apple_health",
      device: true,
      icon: "heart",
      owner: "visitor:ann",
      suggestion: health,
    });
    expect(s.said.map(([chat]) => chat)).toEqual(["main"]);
    const title = (
      s.said[0]?.[1].ui as { components: { id: string; icon?: string }[] }
    ).components.find((c) => c.id === "title");
    expect(title?.icon).toBe("heart");
  });
});

describe("telling the chat Connect was pressed in", () => {
  it("tells it of a reconnect, and offers nothing again", async () => {
    const s = setup();
    expect(
      await s.suggestions.connected(gmailAccount({ fromChat: "topic", reconnected: true })),
    ).toBe("none");
    expect(s.said).toEqual([]);
    expect(s.told).toEqual([["topic", "google", "none"]]);
  });

  it("tells it without what was shown while posting takes longer", async () => {
    // A source that stays waiting: the card is decided only once it gives up.
    const s = setup({ status: "waiting", waits: { tell: 0, ready: 60, poll: 20 } });
    const shown = s.suggestions.connected(gmailAccount({ fromChat: "topic" }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(s.told).toEqual([["topic", "google", undefined]]);
    expect(await shown).toBe("intro");
    // Told once only.
    expect(s.told).toHaveLength(1);
  });
});

describe("a press on the card", () => {
  const offered = async (s: ReturnType<typeof setup>, account = gmailAccount()) => {
    await s.suggestions.connected(account);
    return s.offers()[0]!;
  };

  it("follows with the deliveries picked, settles the card and tells the Concierge", async () => {
    const s = setup();
    const offer = await offered(s);
    expect(
      await s.suggestions.press(
        offer.messageId,
        SUGGESTION_EVENTS.accept,
        { picked: ["digest"] },
        GUARDIAN_OWNER,
      ),
    ).toEqual({ ok: true });
    expect(s.follows).toEqual([
      [
        { source: "google", delivery: { now: false, digest: true }, chatId: "main" },
        GUARDIAN_OWNER,
      ],
    ]);
    const settled = s.rewritten.get(offer.messageId)![0]!;
    expect(texts(settled)).toContain("Turned on: Watch my inbox");
    // The buttons and choices go; a card lists no examples, open or settled.
    expect(texts(settled)).not.toContain("Later you can say:");
    expect(JSON.stringify(settled.ui)).not.toContain(SUGGESTION_EVENTS.accept);
    expect(s.turns).toEqual([
      ["main", '<suggestion_answered service="google" suggestion="gmail.inbox" picked="digest"/>'],
    ]);
    expect(s.offers()[0]?.outcome).toBe("accepted");
    // A second press finds it answered.
    expect(
      await s.suggestions.press(offer.messageId, SUGGESTION_EVENTS.accept, {}, GUARDIAN_OWNER),
    ).toMatchObject({ ok: false, status: 409 });
  });

  it("refuses a press with nothing picked, by another person, or once disconnected", async () => {
    const s = setup();
    const offer = await offered(s);
    const press = (context: Record<string, unknown>, who: string | null = GUARDIAN_OWNER) =>
      s.suggestions.press(offer.messageId, SUGGESTION_EVENTS.accept, context, who);
    expect(await press({ picked: [] })).toMatchObject({ ok: false, status: 400 });
    expect(await press({ picked: ["now"] }, "visitor:ann")).toMatchObject({
      ok: false,
      status: 404,
    });
    s.connected.now = false;
    expect(await press({ picked: ["now"] })).toMatchObject({
      ok: false,
      status: 409,
      error: "Gmail is no longer connected.",
    });
    expect(s.follows).toEqual([]);
    expect(s.offers()[0]?.outcome).toBe("open");
  });

  it("starts the scheduled task a device's suggestion names", async () => {
    const s = setup();
    const offer = await offered(s, {
      kind: "apple_health",
      label: "Apple Health",
      accountKey: "apple_health",
      device: true,
      suggestion: health,
    });
    expect(
      await s.suggestions.press(offer.messageId, SUGGESTION_EVENTS.accept, {}, GUARDIAN_OWNER),
    ).toEqual({ ok: true });
    expect(s.scheduled).toEqual([
      {
        conciergeChatId: "main",
        owner: GUARDIAN_OWNER,
        title: "Daily health summary",
        schedule: { at: "09:00", report: "every_run", brief: "Sum up my health." },
      },
    ]);
  });

  it("skips: the card settles, and the Concierge hears nothing", async () => {
    const s = setup();
    const offer = await offered(s);
    expect(
      await s.suggestions.press(offer.messageId, SUGGESTION_EVENTS.skip, {}, GUARDIAN_OWNER),
    ).toEqual({ ok: true });
    expect(texts(s.rewritten.get(offer.messageId)![0]!)).toContain(
      "Skipped. You can still ask me any time.",
    );
    expect(texts(s.rewritten.get(offer.messageId)![0]!)).not.toContain("Later you can say:");
    expect(s.turns).toEqual([]);
    expect(s.offers()[0]?.outcome).toBe("skipped");
  });
});
