import { describe, expect, it } from "@rstest/core";
import {
  accountRoute,
  buildConnectionCards,
  cardRoute,
  connectionAccountType,
  isConnectedCard,
} from "@/lib/connection-cards";
import type { ApiConnection, GrantDisplay } from "@/lib/connections-api";
import type { ComposioCliStatus } from "@/lib/provider-types";
import { stateOfGrants } from "@/test/connection-state";

/**
 * The presentation fold over `GET /api/connections`: one card per service,
 * registry grant states verbatim on the slots, plus the two brand quirks —
 * the Telegram personal account (`telegram_user` service) folds onto the
 * Telegram card as its `session` slot, and the Composio broker appends as a
 * synthetic card when (and only when) its CLI is installed.
 */

function display(overrides: Partial<GrantDisplay> = {}): GrantDisplay {
  return { displayName: null, handle: null, email: null, avatarUrl: null, ...overrides };
}

function conn(
  overrides: Partial<ApiConnection> & Pick<ApiConnection, "connectionKind">,
): ApiConnection {
  return {
    id: `conn-${overrides.connectionKind}`,
    label: overrides.connectionKind,
    state: overrides.id === null ? null : stateOfGrants(overrides.grants ?? {}),
    grants: {},
    display: {},
    capabilities: {
      chat: { state: "unlocked" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    ...overrides,
  };
}

function composio(overrides: Partial<ComposioCliStatus> = {}): ComposioCliStatus {
  return {
    installed: true,
    loggedIn: false,
    loginPending: false,
    webUrl: null,
    orgId: null,
    testUserId: null,
    error: null,
    ...overrides,
  };
}

describe("buildConnectionCards — active setup discovery", () => {
  it("threads the per-grant active setup id onto its slot", () => {
    const cards = buildConnectionCards([
      conn({
        connectionKind: "discord",
        id: "conn-discord",
        grants: { bot: "unauthorized" },
        setups: { bot: "cid-123" },
      }),
    ]);
    const discord = cards.find((c) => c.service === "discord");
    expect(discord?.slots[0].activeSetupCid).toBe("cid-123");
  });

  it("defaults the active setup id to null when none is in progress", () => {
    const cards = buildConnectionCards([
      conn({ connectionKind: "discord", id: "conn-discord", grants: { bot: "unauthorized" } }),
    ]);
    const discord = cards.find((c) => c.service === "discord");
    expect(discord?.slots[0].activeSetupCid).toBeNull();
  });
});

describe("buildConnectionCards — runtime degradation", () => {
  it("projects an unlocked capability degradation onto its connection card", () => {
    const cards = buildConnectionCards([
      conn({
        connectionKind: "linkedin",
        grants: { session: "authorized" },
        capabilities: {
          chat: {
            state: "unlocked",
            degradation: {
              reason: "LinkedIn reported a stale session.",
              retryAt: "2026-07-20T12:00:00.000Z",
            },
          },
          act: { state: "unsupported" },
          watch: { state: "unsupported" },
        },
      }),
    ]);

    expect(cards[0].degradation).toEqual({
      reason: "LinkedIn reported a stale session.",
      retryAt: "2026-07-20T12:00:00.000Z",
    });
    expect(cards[0].slots[0].state).toBe("working");
  });
});

describe("buildConnectionCards — Telegram fold", () => {
  it("folds telegram_user onto the Telegram card as its session slot", () => {
    const cards = buildConnectionCards([
      conn({
        connectionKind: "telegram",
        id: "conn-tg",
        grants: { bot: "authorized" },
        display: { bot: display({ handle: "mybot" }) },
      }),
      conn({
        connectionKind: "telegram_user",
        id: "conn-tg-user",
        grants: { session: "authorized" },
        display: { session: display({ displayName: "My Name", handle: "me" }) },
      }),
    ]);

    // One card — no separate telegram_user card.
    expect(cards.map((c) => c.service)).toEqual(["telegram"]);
    const telegram = cards[0];
    expect(telegram.label).toBe("Telegram");
    expect(telegram.slots).toHaveLength(2);

    const bot = telegram.slots.find((s) => s.key === "bot");
    expect(bot).toMatchObject({
      connectionId: "conn-tg",
      grant: "bot",
      state: "working",
      identity: "mybot",
    });

    // The session slot keeps its OWN connection id + grant (it revokes against
    // the telegram_user row) and carries the account's display identity.
    const session = telegram.slots.find((s) => s.key === "session");
    expect(session).toMatchObject({
      connectionId: "conn-tg-user",
      grant: "session",
      state: "working",
      identity: "My Name",
    });
    expect(session?.display).toEqual(display({ displayName: "My Name", handle: "me" }));
  });

  it("folds telegram_user onto a Telegram bot whose channel is not named after the brand", () => {
    const cards = buildConnectionCards([
      conn({
        connectionKind: "telegram",
        id: "conn-tg",
        channel: "0b8c8f5e-5d0a-4f43-9d55-7b0f8e3f2a10",
        grants: { bot: "authorized" },
      }),
      conn({
        connectionKind: "telegram_user",
        id: "conn-tg-user",
        grants: { session: "authorized" },
      }),
    ]);

    expect(cards).toHaveLength(1);
    expect(cards[0].slots.map((slot) => slot.key)).toEqual(["bot", "session"]);
  });

  it("marks the Telegram card when the folded personal account's channel knows no account", () => {
    const user = conn({
      connectionKind: "telegram_user",
      id: "conn-tg-user",
      grants: { session: "authorized" },
      accountUnknown: true,
    });
    const withBot = buildConnectionCards([
      conn({ connectionKind: "telegram", id: "conn-tg", grants: { bot: "authorized" } }),
      user,
    ]);
    expect(withBot[0].accountUnknown).toBe(true);
    expect(buildConnectionCards([user])[0].accountUnknown).toBe(true);
  });

  it("a personal account with no telegram connection still yields a Telegram card with just the session slot", () => {
    const cards = buildConnectionCards([
      conn({
        connectionKind: "telegram_user",
        id: "conn-tg-user",
        grants: { session: "degraded" },
        display: { session: display({ displayName: "My Name" }) },
      }),
    ]);

    expect(cards).toHaveLength(1);
    const telegram = cards[0];
    expect(telegram.service).toBe("telegram");
    expect(telegram.label).toBe("Telegram");
    expect(telegram.kind).toBe("channel");
    expect(telegram.slots).toHaveLength(1);
    expect(telegram.slots[0]).toMatchObject({
      key: "session",
      connectionId: "conn-tg-user",
      grant: "session",
      state: "broken",
      identity: "My Name",
    });
  });
});

describe("buildConnectionCards — Composio card", () => {
  it("appends a composio card only when the CLI is installed, and always last", () => {
    const connections = [
      conn({ connectionKind: "github", grants: { user: "authorized" } }),
      conn({ connectionKind: "telegram", grants: { bot: "authorized" } }),
    ];

    expect(buildConnectionCards(connections).some((c) => c.service === "composio")).toBe(false);
    expect(buildConnectionCards(connections, null).some((c) => c.service === "composio")).toBe(
      false,
    );
    expect(
      buildConnectionCards(connections, composio({ installed: false })).some(
        (c) => c.service === "composio",
      ),
    ).toBe(false);

    const withComposio = buildConnectionCards(connections, composio({ installed: true }));
    const last = withComposio[withComposio.length - 1];
    expect(last.service).toBe("composio");
    expect(last.kind).toBe("composio");
    expect(last.label).toBe("Composio");
  });

  it("maps the CLI login state onto the synthetic slot's state", () => {
    const loggedOut = buildConnectionCards([], composio({ loggedIn: false }));
    expect(loggedOut[0].slots).toEqual([
      {
        key: "user",
        connectionId: null,
        grant: null,
        state: null,
        display: null,
        identity: null,
        activeSetupCid: null,
        link: null,
      },
    ]);

    const loggedIn = buildConnectionCards([], composio({ loggedIn: true }));
    expect(loggedIn[0].slots[0].state).toBe("working");
    expect(loggedIn[0].slots[0].accountType).toBeUndefined();
  });
});

describe("buildConnectionCards — ordering", () => {
  it("sorts known services into the fixed order regardless of input order", () => {
    const cards = buildConnectionCards([
      conn({ connectionKind: "shopify" }),
      conn({ connectionKind: "google" }),
      conn({ connectionKind: "github" }),
      conn({ connectionKind: "email" }),
      conn({ connectionKind: "discord" }),
      conn({ connectionKind: "feishu" }),
      conn({ connectionKind: "whatsapp" }),
      conn({ connectionKind: "telegram" }),
    ]);
    expect(cards.map((c) => c.service)).toEqual([
      "telegram",
      "whatsapp",
      "discord",
      "email",
      "feishu",
      "github",
      "google",
      "shopify",
    ]);
  });

  it("places unknown services after the known ones, alphabetically, with composio last", () => {
    const cards = buildConnectionCards(
      [
        conn({ connectionKind: "zulip" }),
        conn({ connectionKind: "shopify" }),
        conn({ connectionKind: "acme" }),
        conn({ connectionKind: "telegram" }),
      ],
      composio(),
    );
    expect(cards.map((c) => c.service)).toEqual([
      "telegram",
      "shopify",
      "acme",
      "zulip",
      "composio",
    ]);
  });
});

describe("buildConnectionCards — slot mapping", () => {
  it.each([
    ["telegram", "bot", "bot", "bot"],
    ["discord", "bot", "bot", "bot"],
    ["feishu", "app", "bot", "bot"],
    ["discord_app", "bot", "officialApp", "bot"],
    ["slack_app", "bot", "officialApp", "bot"],
    ["telegram_user", "session", "personal", "session"],
    ["whatsapp", "session", "personal", "bot"],
    ["linkedin", "session", "personal", "bot"],
    ["github", "user", "personal", "user"],
    ["google", "user", "personal", "user"],
    ["microsoft", "user", "personal", "user"],
    ["email", "inbox", "agentInbox", "bot"],
    ["shopify", "store", "store", "user"],
    ["agents", "cloud", "agent", "bot"],
  ])("classifies %s.%s as %s and keeps the %s copy slot", (connectionKind, grant, accountType, key) => {
    expect(connectionAccountType(connectionKind, grant)).toBe(accountType);
    const [card] = buildConnectionCards([
      conn({ connectionKind, grants: { [grant]: "authorized" } }),
    ]);
    expect(card.slots[0]).toMatchObject({ grant, accountType, key });
  });

  it("leaves empty and unknown grants unclassified", () => {
    expect(connectionAccountType("composio", null)).toBeUndefined();
    expect(connectionAccountType("composio", "")).toBeUndefined();
    expect(connectionAccountType("unknown", "bot")).toBeUndefined();
    expect(connectionAccountType("feishu", "bot")).toBeUndefined();
    const [card] = buildConnectionCards([
      conn({ connectionKind: "github", grants: { future: "authorized" } }),
    ]);
    expect(card.slots[0].accountType).toBeUndefined();
    expect(card.slots[0].key).toBe("user");
  });

  it("maps each channel's Talk grant onto the bot slot whatever the grant is named", () => {
    const cards = buildConnectionCards([
      conn({ connectionKind: "whatsapp", grants: { session: "unauthorized" } }),
      conn({ connectionKind: "email", grants: { inbox: "authorized" } }),
    ]);
    for (const card of cards) {
      expect(card.slots).toHaveLength(1);
      expect(card.slots[0].key, `${card.service} grant should render as bot`).toBe("bot");
    }
    // The revoke target stays the registry grant name, not the slot key.
    expect(cards.find((c) => c.service === "whatsapp")?.slots[0].grant).toBe("session");
  });

  it("maps OAuth grants onto the user slot, Shopify's store grant included", () => {
    const cards = buildConnectionCards([
      conn({ connectionKind: "shopify", grants: { store: "authorized" } }),
      conn({ connectionKind: "github", grants: { user: "authorized" } }),
    ]);
    const shopify = cards.find((c) => c.service === "shopify");
    expect(shopify?.slots[0]).toMatchObject({ key: "user", grant: "store" });
    expect(cards.find((c) => c.service === "github")?.slots[0].key).toBe("user");
  });

  it("folds the slot identity as displayName || handle || email", () => {
    const cards = buildConnectionCards([
      conn({
        connectionKind: "github",
        grants: { user: "authorized" },
        display: {
          user: display({ displayName: "Ada", handle: "ada", email: "ada@example.com" }),
        },
      }),
      conn({
        connectionKind: "google",
        grants: { user: "authorized" },
        display: { user: display({ handle: "ada", email: "ada@example.com" }) },
      }),
      conn({
        connectionKind: "shopify",
        grants: { store: "authorized" },
        display: { store: display({ email: "ada@example.com" }) },
      }),
      conn({ connectionKind: "telegram", grants: { bot: "unauthorized" }, display: {} }),
    ]);
    const identityOf = (service: string) =>
      cards.find((c) => c.service === service)?.slots[0].identity;
    expect(identityOf("github")).toBe("Ada");
    expect(identityOf("google")).toBe("ada");
    expect(identityOf("shopify")).toBe("ada@example.com");
    expect(identityOf("telegram")).toBeNull();
  });

  it("keeps offerable placeholders: null connection id flows through to the slot", () => {
    const cards = buildConnectionCards([
      conn({ connectionKind: "github", id: null, grants: { user: "unauthorized" } }),
    ]);
    expect(cards[0].slots[0]).toMatchObject({
      connectionId: null,
      grant: "user",
      state: null,
    });
  });
});

describe("buildConnectionCards — kind and labels", () => {
  it("assigns oauth kind to github/google/shopify and channel kind to the talk channels", () => {
    const cards = buildConnectionCards([
      conn({ connectionKind: "github" }),
      conn({ connectionKind: "google" }),
      conn({ connectionKind: "shopify" }),
      conn({ connectionKind: "telegram" }),
      conn({ connectionKind: "whatsapp" }),
      conn({ connectionKind: "email" }),
    ]);
    const kindOf = (service: string) => cards.find((c) => c.service === service)?.kind;
    expect(kindOf("github")).toBe("oauth");
    expect(kindOf("google")).toBe("oauth");
    expect(kindOf("shopify")).toBe("oauth");
    expect(kindOf("telegram")).toBe("channel");
    expect(kindOf("whatsapp")).toBe("channel");
    expect(kindOf("email")).toBe("channel");
  });

  it("uses brand labels for known services and capitalizes unknown ones", () => {
    const cards = buildConnectionCards([
      conn({ connectionKind: "github" }),
      conn({ connectionKind: "whatsapp" }),
      conn({ connectionKind: "zulip" }),
    ]);
    const labelOf = (service: string) => cards.find((c) => c.service === service)?.label;
    expect(labelOf("github")).toBe("GitHub");
    expect(labelOf("whatsapp")).toBe("WhatsApp");
    expect(labelOf("zulip")).toBe("Zulip");
  });

  it("carries the connect hint through to the card", () => {
    const hint = { url: "https://oauth/github", available: true, unavailableReason: null };
    const cards = buildConnectionCards([conn({ connectionKind: "github", connect: hint })]);
    expect(cards[0].connect).toEqual(hint);
  });
});

// Every account after a service's first has an opaque channel id.
const SECOND = "c7d1a0e2-5b3f-4e8a-9c61-2f0b7d4e8a13";
const THIRD = "0a9e4b6d-2c18-4f7e-b3a5-8d6c1e9f0b27";

describe("buildConnectionCards — several accounts per service", () => {
  it("gives each Feishu connection its own card, routed by its channel id", () => {
    const cards = buildConnectionCards([
      conn({
        connectionKind: "feishu",
        id: "conn-feishu-2",
        channel: SECOND,
        grants: { app: "authorized" },
        display: { app: display({ displayName: "Sales Bot" }) },
        agent: "sales:agent",
        severalAccounts: true,
      }),
      conn({
        connectionKind: "feishu",
        id: "conn-feishu",
        channel: "feishu",
        grants: { app: "authorized" },
        severalAccounts: true,
      }),
    ]);

    expect(cards.map((card) => card.route)).toEqual(["feishu", SECOND]);
    const [first, second] = cards;
    expect(first.label).toBe("Feishu");
    expect(first.agent).toBeNull();
    expect(second.label).toBe("Feishu · Sales Bot");
    expect(second.service).toBe("feishu");
    expect(second.slots[0].connectionId).toBe("conn-feishu-2");
    expect(second.agent).toBe("sales:agent");
    expect(second.severalAccounts).toBe(true);
  });

  it("names every account by its bot once a service has several, never by its id", () => {
    const cards = buildConnectionCards([
      conn({
        connectionKind: "feishu",
        channel: "feishu",
        grants: { app: "authorized" },
        display: { app: display({ displayName: "Support Bot" }) },
      }),
      conn({
        connectionKind: "feishu",
        id: "conn-2",
        channel: SECOND,
        grants: { app: "unauthorized" },
      }),
    ]);
    expect(cards.map((card) => card.label)).toEqual(["Feishu · Support Bot", "Feishu"]);
  });

  it("keeps the plain label for a service with one account", () => {
    const cards = buildConnectionCards([
      conn({
        connectionKind: "feishu",
        channel: "feishu",
        grants: { app: "authorized" },
        display: { app: display({ displayName: "Support Bot" }) },
      }),
    ]);
    expect(cards[0].label).toBe("Feishu");
  });

  it("puts the first account first and keeps the server's order for the rest", () => {
    const cards = buildConnectionCards([
      conn({ connectionKind: "feishu", id: "c3", channel: THIRD }),
      conn({ connectionKind: "telegram", id: "t1", channel: "telegram" }),
      conn({ connectionKind: "feishu", id: "c2", channel: SECOND }),
      conn({ connectionKind: "feishu", id: "c1", channel: "feishu" }),
    ]);
    expect(cards.map((card) => card.route)).toEqual(["telegram", "feishu", THIRD, SECOND]);
  });

  it("folds the personal account onto the first account only", () => {
    const cards = buildConnectionCards([
      conn({
        connectionKind: "telegram",
        id: "t1",
        channel: "telegram",
        grants: { bot: "authorized" },
      }),
      conn({
        connectionKind: "telegram",
        id: "t2",
        channel: SECOND,
        grants: { bot: "authorized" },
      }),
      conn({
        connectionKind: "telegram_user",
        id: "tu",
        channel: "telegram_user",
        grants: { session: "unauthorized" },
      }),
    ]);
    const first = cards.find((card) => card.route === "telegram");
    const second = cards.find((card) => card.route === SECOND);
    expect(first?.slots.map((slot) => slot.key)).toEqual(["bot", "session"]);
    expect(second?.slots.map((slot) => slot.key)).toEqual(["bot"]);
  });

  it("routes a placeholder by its service", () => {
    const cards = buildConnectionCards([
      conn({ connectionKind: "discord", id: null, channel: null, grants: { bot: "unauthorized" } }),
    ]);
    expect(cards[0].route).toBe("discord");
    // The bot the guardian makes; Rome's own Discord bot is "Discord".
    expect(cards[0].label).toBe("Discord bot");
  });

  it("renders as before when the server omits the account fields", () => {
    const cards = buildConnectionCards([
      conn({ connectionKind: "feishu", grants: { app: "authorized" } }),
    ]);
    expect(cards[0].route).toBe("feishu");
    expect(cards[0].severalAccounts).toBe(false);
  });
});

describe("Connected cards", () => {
  it("counts working and broken connections as connected, and placeholders as not", () => {
    const cards = buildConnectionCards([
      conn({ connectionKind: "github", grants: { user: "authorized" } }),
      conn({ connectionKind: "shopify", grants: { store: "degraded" } }),
      conn({ connectionKind: "google", id: null, grants: { user: "unauthorized" } }),
    ]);
    expect(cards.filter(isConnectedCard).map((card) => card.service)).toEqual([
      "github",
      "shopify",
    ]);
  });

  it("counts a Telegram card with only its personal account as connected", () => {
    const cards = buildConnectionCards([
      conn({ connectionKind: "telegram_user", grants: { session: "authorized" } }),
    ]);
    expect(cards.map((card) => [card.service, isConnectedCard(card)])).toEqual([
      ["telegram", true],
    ]);
  });
});

describe("buildConnectionCards — one GitHub card", () => {
  const oauthPlaceholder = conn({
    connectionKind: "github",
    id: null,
    grants: { user: "unauthorized" },
  });
  const appPlaceholder = conn({
    connectionKind: "github_app",
    id: null,
    grants: { user: "unauthorized" },
  });

  it("leads with Rome's GitHub App and folds the OAuth app under Advanced while neither is connected", () => {
    const cards = buildConnectionCards([oauthPlaceholder, appPlaceholder]);
    const github = cards.filter((card) => card.service.startsWith("github"));
    expect(github).toHaveLength(1);
    expect(github[0]).toMatchObject({
      route: "github",
      service: "github_app",
      label: "GitHub",
      githubMethod: "app",
    });
    expect(github[0].advanced?.map((card) => card.service)).toEqual(["github"]);
    expect(isConnectedCard(github[0])).toBe(false);
  });

  it("shows the GitHub App connection without Advanced once it is connected", () => {
    const cards = buildConnectionCards([
      oauthPlaceholder,
      conn({ connectionKind: "github_app", grants: { user: "authorized" } }),
    ]);
    const github = cards.filter((card) => card.service.startsWith("github"));
    expect(github).toHaveLength(1);
    expect(github[0]).toMatchObject({
      route: "github",
      service: "github_app",
      githubMethod: "app",
    });
    expect(github[0].advanced).toBeUndefined();
    expect(isConnectedCard(github[0])).toBe(true);
    expect(accountRoute(cards, "conn-github_app")).toBe("github");
  });

  it("keeps a guardian connected through the OAuth app on that connection, working or broken", () => {
    for (const grant of ["authorized", "degraded"] as const) {
      const cards = buildConnectionCards([
        conn({ connectionKind: "github", grants: { user: grant } }),
        appPlaceholder,
      ]);
      const github = cards.filter((card) => card.service.startsWith("github"));
      expect(github).toHaveLength(1);
      expect(github[0]).toMatchObject({
        route: "github",
        service: "github",
        githubMethod: "oauth",
      });
      expect(github[0].advanced).toBeUndefined();
      expect(isConnectedCard(github[0])).toBe(true);
    }
  });

  it("leaves the GitHub card as it was when Rome's GitHub App is not offered", () => {
    const cards = buildConnectionCards([oauthPlaceholder]);
    expect(cards).toHaveLength(1);
    expect(cards[0].githubMethod).toBeUndefined();
    expect(cards[0].advanced).toBeUndefined();
  });

  it("opens github_app's own route at the one GitHub card", () => {
    const folded = buildConnectionCards([oauthPlaceholder, appPlaceholder]);
    expect(cardRoute(folded, "github_app")).toBe("github");
    expect(cardRoute(folded, "google")).toBe("google");
  });
});

describe("buildConnectionCards — one Discord card", () => {
  const appPlaceholder = conn({
    connectionKind: "discord_app",
    id: null,
    channel: null,
    grants: { bot: "unauthorized" },
  });
  const botPlaceholder = conn({
    connectionKind: "discord",
    id: null,
    channel: null,
    grants: { bot: "unauthorized" },
  });
  const app = (grant: "authorized" | "degraded" = "authorized") =>
    conn({
      connectionKind: "discord_app",
      id: "app",
      channel: "discord_app",
      grants: { bot: grant },
    });
  const bot = (
    id: string,
    channel: string,
    name: string,
    grant: "authorized" | "degraded" = "authorized",
  ) =>
    conn({
      connectionKind: "discord",
      id,
      channel,
      grants: { bot: grant },
      display: { bot: display({ displayName: name }) },
    });

  it("leads with Rome's bot and folds the own bot under it while neither is connected", () => {
    const cards = buildConnectionCards([botPlaceholder, appPlaceholder]);
    const discord = cards.filter((card) => card.service.startsWith("discord"));
    expect(discord).toHaveLength(1);
    expect(discord[0]).toMatchObject({
      route: "discord_app",
      service: "discord_app",
      label: "Discord",
    });
    expect(discord[0].advanced?.map((card) => card.route)).toEqual(["discord"]);
    expect(isConnectedCard(discord[0])).toBe(false);
  });

  it("keeps the own bots under it whichever is connected, and reads connected from either", () => {
    for (const [connections, connected] of [
      [[app(), botPlaceholder], true],
      [[appPlaceholder, bot("b1", "discord", "Mochi")], true],
      [[app(), bot("b1", "discord", "Mochi")], true],
    ] as const) {
      const cards = buildConnectionCards([...connections]);
      const discord = cards.filter((card) => card.service.startsWith("discord"));
      expect(discord).toHaveLength(1);
      expect(discord[0].advanced?.map((card) => card.service)).toEqual(["discord"]);
      expect(isConnectedCard(discord[0])).toBe(connected);
    }
  });

  it("folds every own bot, the first one first, each named by its bot", () => {
    const cards = buildConnectionCards([
      app(),
      bot("b2", "ch-2", "Scout"),
      bot("b1", "discord", "Mochi"),
    ]);
    const discord = cards.filter((card) => card.service.startsWith("discord"));
    expect(discord).toHaveLength(1);
    expect(discord[0].advanced?.map((card) => [card.route, card.label])).toEqual([
      ["discord", "Discord bot · Mochi"],
      ["ch-2", "Discord bot · Scout"],
    ]);
  });

  it("opens an own bot's route and account at the one Discord card", () => {
    const cards = buildConnectionCards([
      app(),
      bot("b1", "discord", "Mochi"),
      bot("b2", "ch-2", "Scout"),
    ]);
    expect(cardRoute(cards, "discord")).toBe("discord_app");
    expect(cardRoute(cards, "ch-2")).toBe("discord_app");
    expect(accountRoute(cards, "b2")).toBe("discord_app");
    expect(accountRoute(cards, "app")).toBe("discord_app");
  });

  it("leaves the own bot's card as it was when Rome's bot is not listed", () => {
    const cards = buildConnectionCards([bot("b1", "discord", "Mochi")]);
    expect(cards.map((card) => [card.route, card.label])).toEqual([["discord", "Discord bot"]]);
    expect(cards[0].advanced).toBeUndefined();
  });
});
