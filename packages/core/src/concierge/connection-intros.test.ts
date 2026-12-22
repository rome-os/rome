import { describe, expect, it } from "@rstest/core";
import { GUARDIAN_OWNER } from "../webchat/owner.js";
import { type ConnectedAccount, ConnectionIntros } from "./connection-intros.js";
import type { ConciergeFollowing } from "./service-follows.js";

function setup(
  options: {
    status?: "ready" | "waiting" | "none";
    followFails?: boolean;
    language?: string;
    /** Real waits, in milliseconds, for a test of what happens while posting takes long. */
    waits?: { tell: number; ready: number; poll: number };
  } = {},
) {
  const settings = new Map<string, unknown>();
  const said: [string, string][] = [];
  const told: [string, string, string | undefined][] = [];
  const follows: [Record<string, unknown>, string][] = [];
  /** Which chat is whose live dashboard Concierge chat. */
  const chats = new Map([
    ["main", GUARDIAN_OWNER],
    ["topic", GUARDIAN_OWNER],
    ["visitor-main", "visitor:ann"],
  ]);
  const following = {
    sourceStatus: async () => options.status ?? "ready",
    isFollowing: async () => false,
    follow: async (change: Record<string, unknown>, owner: string) => {
      if (options.followFails) throw new Error("subscription failed");
      follows.push([change, owner]);
      return {};
    },
  } as unknown as ConciergeFollowing;
  const intros = new ConnectionIntros({
    service: {
      ownerOfLiveChat: async (chatId: string) => chats.get(chatId) ?? null,
      ensureChatId: async (owner: string) => (owner === GUARDIAN_OWNER ? "main" : "visitor-main"),
      language: async () => options.language ?? null,
      sayAsRome: async (chatId: string, part: { type: string; content: string }) => {
        expect(part.type).toBe("text");
        said.push([chatId, part.content]);
        return `m${said.length}`;
      },
      serviceConnected: (chatId: string, service: string, shown?: string) =>
        void told.push([chatId, service, shown]),
    } as never,
    following: () => following,
    settings: {
      get: (async (key: string) => settings.get(key) ?? null) as never,
      set: async (key: string, value: unknown) => void settings.set(key, value),
    },
    stillConnected: () => true,
    sleep: options.waits
      ? (ms: number) =>
          new Promise((resolve) => setTimeout(resolve, Math.min(ms, options.waits!.poll)))
      : async () => {},
    readyWaitMs: options.waits?.ready ?? 0,
    ...(options.waits ? { tellWaitMs: options.waits.tell } : {}),
  });
  return { intros, settings, said, told, follows };
}

const github = (more: Partial<ConnectedAccount> = {}): ConnectedAccount => ({
  kind: "github",
  label: "GitHub",
  accountKey: "github:1",
  connectionId: "gh-1",
  intro: { en: "Ask me about it.", "zh-CN": "可以直接问我。" },
  ...more,
});

describe("a connected account", () => {
  it("gets one line in the chat Connect was pressed in", async () => {
    const s = setup();
    expect(await s.intros.connected(github({ fromChat: "topic" }))).toBe("intro");
    expect(s.said).toEqual([["topic", "GitHub is connected. Ask me about it."]]);
    expect(s.told).toEqual([["topic", "github", "intro"]]);
  });

  it("reads in the guardian's language", async () => {
    for (const language of ["zh-CN", "zh-TW"]) {
      const s = setup({ language });
      await s.intros.connected(github());
      expect(s.said).toEqual([["main", "GitHub 已连接。可以直接问我。"]]);
    }
  });

  it("goes to the person's main chat when Connect was pressed in no chat of theirs", async () => {
    const s = setup();
    await s.intros.connected(github({ fromChat: "visitor-main" }));
    expect(s.said.map(([chat]) => chat)).toEqual(["main"]);
    expect(s.told).toEqual([]);
  });

  it("is introduced once per person, and still lets the Concierge go on", async () => {
    const s = setup();
    await s.intros.connected(github());
    expect(await s.intros.connected(github({ fromChat: "topic" }))).toBe("none");
    expect(s.told).toEqual([["topic", "github", "none"]]);
    expect(await s.intros.connected(github({ accountKey: "github:2" }))).toBe("intro");
    expect(await s.intros.connected(github({ owner: "visitor:ann" }))).toBe("intro");
    expect(s.said.map(([chat]) => chat)).toEqual(["main", "main", "visitor-main"]);
  });

  it("is not introduced again after a suggestion card an older Rome showed for it", async () => {
    const s = setup();
    s.settings.set("connectionSuggestions", {
      offers: [{ id: "o1", owner: GUARDIAN_OWNER, accountKey: "github:1", shown: "card" }],
    });
    expect(await s.intros.connected(github())).toBe("none");
    expect(s.said).toEqual([]);
  });

  it("says nothing for a kind with no intro, and tells the chat it is connected", async () => {
    const s = setup();
    expect(await s.intros.connected(github({ intro: undefined, fromChat: "topic" }))).toBe("none");
    expect(s.said).toEqual([]);
    expect(s.told).toEqual([["topic", "github", "none"]]);
  });

  it("says nothing on a reconnect, and tells the chat it is connected", async () => {
    const s = setup();
    await s.intros.connected(github({ fromChat: "topic", reconnected: true }));
    expect(s.said).toEqual([]);
    expect(s.told).toEqual([["topic", "github", "none"]]);
  });

  it("gives a device's capability to the guardian alone", async () => {
    const s = setup();
    await s.intros.connected(
      github({
        kind: "apple_health",
        accountKey: "apple_health",
        device: true,
        owner: "visitor:ann",
      }),
    );
    expect(s.said.map(([chat]) => chat)).toEqual(["main"]);
  });
});

describe("automatic mail alerts", () => {
  const gmail = (connectionId = "mail-1", more: Partial<ConnectedAccount> = {}) =>
    github({
      kind: "google",
      label: "Gmail",
      accountKey: "google:me@example.com",
      connectionId,
      autoFollow: {
        kinds: { new_mail: true },
        intro: { en: "Alerts are on.", "zh-CN": "提醒已开。" },
      },
      ...more,
    });

  it("turns on before it says so", async () => {
    const s = setup({ language: "zh-CN" });
    expect(await s.intros.connected(gmail())).toBe("intro");
    expect(s.follows).toEqual([
      [
        {
          source: "google",
          kinds: { new_mail: true },
          delivery: { now: true, digest: true },
          chatId: "main",
        },
        GUARDIAN_OWNER,
      ],
    ]);
    expect(s.said).toEqual([["main", "Gmail 已连接。提醒已开。"]]);
  });

  it("keeps an off decision within one connection but resets after explicit disconnect and new id", async () => {
    const s = setup();
    await s.intros.connected(gmail());
    await s.intros.connected(gmail());
    await s.intros.connected(gmail("mail-1", { reconnected: true }));
    expect(s.follows).toHaveLength(1);
    await s.intros.connected(gmail("mail-2"));
    expect(s.follows).toHaveLength(2);
    expect(s.said).toHaveLength(2);
  });

  it("does not promise alerts when readiness or follow fails", async () => {
    for (const options of [{ status: "waiting" as const }, { followFails: true }]) {
      const s = setup(options);
      await s.intros.connected(gmail());
      expect(s.said).toEqual([["main", "Gmail is connected. Ask me about it."]]);
    }
  });

  it("tells the chat it is connected while the inbox is still getting ready", async () => {
    const s = setup({ status: "waiting", waits: { tell: 0, ready: 60, poll: 20 } });
    const shown = s.intros.connected(gmail("mail-1", { fromChat: "topic" }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(s.told).toEqual([["topic", "google", undefined]]);
    expect(await shown).toBe("intro");
    expect(s.told).toHaveLength(1);
  });

  it("does not turn an old declined card into an automatic follow on upgrade", async () => {
    const s = setup();
    s.settings.set("connectionSuggestions", {
      offers: [
        { owner: GUARDIAN_OWNER, accountKey: "google:me@example.com", connectionId: "mail-1" },
      ],
    });
    await s.intros.connected(gmail());
    expect(s.follows).toHaveLength(0);
    expect(s.said).toHaveLength(0);
    await s.intros.connected(gmail("mail-2"));
    expect(s.follows).toHaveLength(1);
  });

  it("recovers a preparing crash without silently re-granting a same-connection off decision", async () => {
    const s = setup({ language: "zh-CN" });
    s.settings.set("mailAutoFollow:guardian:mail-1", { outcome: "preparing" });
    await s.intros.connected(gmail());
    expect(s.follows).toEqual([]);
    expect(s.said[0]?.[1]).toContain("目前没有开启");
    await s.intros.connected(gmail());
    expect(s.said).toHaveLength(1);
  });

  it("cancels a pending line if the owner turned alerts off before it was sent", async () => {
    const s = setup();
    s.settings.set("mailAutoFollow:guardian:mail-1", {
      outcome: "enabled",
      pending: true,
      chatId: "main",
      content: "Alerts are on.",
      messageId: "intro-before-crash",
    });
    await s.intros.connected(gmail());
    expect(s.follows).toEqual([]);
    expect(s.said).toEqual([]);
    expect(s.settings.get("mailAutoFollow:guardian:mail-1")).toMatchObject({ pending: false });
  });
});
