import { describe, expect, it } from "@rstest/core";
import { GUARDIAN_OWNER } from "../webchat/owner.js";
import { type ConnectedAccount, ConnectionIntros } from "./connection-intros.js";
import type { ConciergeFollowing } from "./service-follows.js";

type SourceStatus = "ready" | "waiting" | "none";

function setup(
  options: {
    status?: SourceStatus | (() => SourceStatus);
    followFails?: boolean;
    language?: string;
    /** Whether Rome still has the connection. */
    connected?: () => boolean;
    /** Answers whether the account reaches nothing, at each look. */
    reachesNothing?: () => boolean | null;
    now?: () => number;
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
    sourceStatus: async (_source: string, connectionId: string) => ({
      status: typeof options.status === "function" ? options.status() : (options.status ?? "ready"),
      target: `${connectionId}@example.com`,
    }),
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
    stillConnected: options.connected ?? (() => true),
    ...(options.reachesNothing
      ? { reach: { kind: "github", isNothing: async () => options.reachesNothing!() } }
      : {}),
    ...(options.now ? { now: options.now } : {}),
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

  it("waits for the guardian to pick repositories before anything is said", async () => {
    let now = 0;
    let connected = true;
    const looks: (boolean | null)[] = [null, true, false];
    const seen: unknown[] = [];
    const s = setup({
      now: () => now,
      connected: () => connected,
      reachesNothing: () => {
        const tells = s.intros.tells("topic", "github");
        connected = false;
        const tellsOfNone = s.intros.tells("topic", "github");
        connected = true;
        seen.push([s.said.length, s.told.length, tells, tellsOfNone]);
        return looks.shift()!;
      },
    });
    expect(await s.intros.connected(github({ fromChat: "topic" }))).toBe("intro");
    // Meanwhile a client that sees it connect leaves the telling to Rome, but
    // not of another account, once this one is disconnected.
    const quiet = [0, 0, true, false];
    expect(seen).toEqual([quiet, quiet, quiet]);
    expect(s.told).toEqual([["topic", "github", "intro"]]);
    // It still counts a little after, for a client whose look comes later.
    expect(s.intros.tells("topic", "github")).toBe(true);
    now += 61_000;
    expect(s.intros.tells("topic", "github")).toBe(false);
  });

  it("keeps looking past the first minutes, whatever GitHub fails to answer then", async () => {
    let now = 0;
    const looks: (boolean | null)[] = [true, null, null, false];
    const s = setup({ reachesNothing: () => looks.shift()!, now: () => (now += 6 * 60_000) });
    expect(await s.intros.connected(github({ fromChat: "topic" }))).toBe("intro");
    expect(looks).toEqual([]);
    expect(s.told).toHaveLength(1);
  });

  it("says nothing of an account disconnected first, and is not held back by a silent platform", async () => {
    let connected = true;
    const gone = setup({
      connected: () => connected,
      reachesNothing: () => {
        connected = false;
        return false;
      },
    });
    expect(await gone.intros.connected(github({ fromChat: "topic" }))).toBe("none");
    expect([gone.said, gone.told]).toEqual([[], []]);
    expect(gone.intros.tells("topic", "github")).toBe(false);

    let now = 0;
    const silent = setup({ reachesNothing: () => null, now: () => (now += 60_000) });
    expect(await silent.intros.connected(github({ fromChat: "topic" }))).toBe("intro");
  });

  it("counts the chat as told when the first look finds repositories, and only a chat it tells", async () => {
    const s = setup({ reachesNothing: () => false, now: () => 0 });
    await s.intros.connected(github({ fromChat: "topic" }));
    expect(s.intros.tells("topic", "github")).toBe(true);
    // Another person's chat, which Rome does not tell.
    await s.intros.connected(github({ accountKey: "github:2", fromChat: "visitor-main" }));
    expect(s.told).toHaveLength(1);
    expect(s.intros.tells("visitor-main", "github")).toBe(false);
    // Nor another kind: a toolkit may share its name, and Rome tells nothing of that.
    await s.intros.connected(github({ kind: "google", accountKey: "google:1", fromChat: "topic" }));
    expect(s.intros.tells("topic", "google")).toBe(false);
  });

  it("tells a chat once when its account is signed in to again meanwhile", async () => {
    const looks: (boolean | null)[] = [true, false];
    const s = setup({ reachesNothing: () => looks.shift()! });
    const first = s.intros.connected(github({ fromChat: "topic" }));
    expect(await s.intros.connected(github({ fromChat: "topic", reconnected: true }))).toBe("none");
    expect(await first).toBe("intro");
    expect(s.told).toHaveLength(1);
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
        failed: { en: "Alerts are off.", "zh-CN": "提醒没开。" },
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
          target: "mail-1@example.com",
          kinds: { new_mail: true },
          delivery: { now: true, digest: true },
          chatId: "main",
        },
        GUARDIAN_OWNER,
      ],
    ]);
    expect(s.said).toEqual([["main", "Gmail 已连接。提醒已开。"]]);
  });

  it("leaves alerts alone on a reconnect, and turns them on again for a new connection", async () => {
    const s = setup();
    await s.intros.connected(gmail());
    await s.intros.connected(gmail("mail-1", { reconnected: true }));
    expect(s.follows).toHaveLength(1);
    expect(s.said).toHaveLength(1);
    await s.intros.connected(gmail("mail-2"));
    expect(s.follows).toHaveLength(2);
    expect(s.said).toHaveLength(2);
  });

  it("says it could not turn alerts on when the inbox is not ready in time or the follow fails", async () => {
    for (const options of [
      { status: "waiting" as const },
      { status: "none" as const },
      { followFails: true },
    ]) {
      const s = setup(options);
      expect(await s.intros.connected(gmail("mail-1", { fromChat: "topic" }))).toBe("intro");
      expect(s.follows).toEqual([]);
      expect(s.said).toEqual([["topic", "Gmail is connected. Alerts are off."]]);
    }
  });

  it("asks again when the first read of the source fails", async () => {
    const statuses = ["none", "ready"] as const;
    let read = 0;
    const s = setup({
      status: () => statuses[Math.min(read++, 1)]!,
      waits: { tell: 1000, ready: 1000, poll: 1 },
    });
    await s.intros.connected(gmail());
    expect(s.said).toEqual([["main", "Gmail is connected. Alerts are on."]]);
  });

  it("says nothing once the account was disconnected during the wait or the follow", async () => {
    const waiting = setup({ connected: () => false });
    expect(await waiting.intros.connected(gmail())).toBe("none");
    expect(waiting.follows).toEqual([]);
    expect(waiting.said).toEqual([]);

    const following = setup({ connected: () => following.follows.length === 0 });
    expect(await following.intros.connected(gmail())).toBe("none");
    expect(following.follows).toHaveLength(1);
    expect(following.said).toEqual([]);
  });

  it("tells the chat it is connected while the inbox is still getting ready", async () => {
    const s = setup({ status: "waiting", waits: { tell: 0, ready: 60, poll: 20 } });
    const shown = s.intros.connected(gmail("mail-1", { fromChat: "topic" }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(s.told).toEqual([["topic", "google", undefined]]);
    expect(await shown).toBe("intro");
    expect(s.told).toHaveLength(1);
  });
});
