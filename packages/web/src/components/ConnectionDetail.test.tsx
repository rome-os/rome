// @rstest-environment jsdom
import type {
  AppConnectionAccessAuditEntryDto,
  ConnectionAppAccessDto,
} from "@rome/api-types/app-connection-access";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";
import { ConnectionDetailBody } from "@/components/ConnectionDetail";
import { buildConnectionCards, type ConnectionCard } from "@/lib/connection-cards";
import type { ApiConnection, ConnectHint, GrantDisplay, GrantState } from "@/lib/connections-api";
import type { ComposioCliStatus } from "@/lib/provider-types";
import { toast } from "sonner";
import { stateOfGrants } from "@/test/connection-state";
import { linkOf } from "@/test/account-links";

rs.mock("sonner", () => ({
  toast: Object.assign(
    rs.fn(() => "toast-id"),
    {
      success: rs.fn(),
      error: rs.fn(),
      dismiss: rs.fn(),
    },
  ),
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  // The ceremony cards self-fetch their transient status on mount
  // (verify-status polls, telegram user/status). Default them all to minimal
  // ok JSON; tests that assert ceremony-fed identity override via
  // mockCeremonyFetch.
  mockCeremonyFetch();
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function mockCeremonyFetch(routes: Record<string, unknown> = {}) {
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url === "/api/approvals") return new Response("[]", { status: 200 });
    for (const [needle, payload] of Object.entries(routes)) {
      if (url.includes(needle)) {
        return new Response(JSON.stringify(payload), { status: 200 });
      }
    }
    return new Response("{}", { status: 200 });
  });
}

function grantDisplay(overrides: Partial<GrantDisplay> = {}): GrantDisplay {
  return { displayName: null, handle: null, email: null, avatarUrl: null, ...overrides };
}

function connection(
  overrides: Partial<ApiConnection> & Pick<ApiConnection, "connectionKind">,
): ApiConnection {
  return {
    id: `conn-${overrides.connectionKind}`,
    label: overrides.connectionKind,
    state: overrides.id === null ? null : stateOfGrants(overrides.grants ?? {}),
    grants: {},
    display: {},
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    channel: null,
    agent: null,
    link: linkOf(overrides.connectionKind),
    severalAccounts: false,
    ...overrides,
  };
}

function oauthConnect(service: string): ConnectHint {
  return { url: `https://oauth/${service}`, available: true, unavailableReason: null };
}

function cardFor(connections: ApiConnection[], service: string): ConnectionCard {
  const card = buildConnectionCards(connections).find((entry) => entry.service === service);
  if (!card) throw new Error(`no card for service ${service}`);
  return card;
}

function renderBody(card: ConnectionCard, composio: ComposioCliStatus | null = null) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ConnectionDetailBody
          card={card}
          composio={composio}
          onRefresh={() => {}}
          onFlash={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("ConnectionDetailBody — Telegram reference (bot slot)", () => {
  it("unconnected bot: bare sole slot with subtitle lead, + bullets under the primary heading, and the token ceremony", () => {
    const telegram = cardFor(
      [connection({ connectionKind: "telegram", grants: { bot: "unauthorized" } })],
      "telegram",
    );
    const { container } = renderBody(telegram);

    // The registry reports no telegram_user connection here, so telegram is
    // single-slot and renders bare: no fallback title (the dialog header
    // already names the service) and no setup subtitle (the ceremony below
    // carries the how-to).
    expect(screen.queryByText("Your agent's Telegram account")).toBeNull();
    expect(screen.queryByText("Create the account with @BotFather.")).toBeNull();
    // Unconnected heading + `+` bullets (identity fallback).
    expect(screen.getByText("This connection will let your agent")).toBeTruthy();
    expect(screen.getByText("Reply when people message this account")).toBeTruthy();
    expect(screen.getByText("Start a task when a new message arrives")).toBeTruthy();
    // Bare sole slot: no inner card box.
    const card = container.querySelector("section");
    expect(card?.className).not.toContain("border");
    // The bot slot runs the generic setup: the unconnected
    // card offers a single Connect action that starts the setup coroutine — the
    // bespoke bot token field + "Setup steps" accordion are gone.
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
    expect(screen.queryByText("Bot token")).toBeNull();
    expect(screen.queryByRole("button", { name: /Setup steps/i })).toBeNull();
  });

  it("connected bot: identity header + Disconnect + ✓ bullets that interpolate the bot username", () => {
    const telegram = cardFor(
      [
        connection({
          connectionKind: "telegram",
          grants: { bot: "authorized" },
          display: { bot: grantDisplay({ handle: "@fujian_helper_bot" }) },
        }),
      ],
      "telegram",
    );
    const { container } = renderBody(telegram);

    // Identity is the card title.
    expect(screen.getByText("@fujian_helper_bot")).toBeTruthy();
    const summary = screen.getByText("Bot").closest("[data-slot=card]");
    expect(summary?.classList.contains("max-w-md")).toBe(true);
    expect(summary?.contains(screen.getByText("@fujian_helper_bot"))).toBe(true);
    // Connected heading + ✓ bullets, with the interpolated identity.
    expect(screen.getByText("This connection lets your agent")).toBeTruthy();
    expect(screen.getByText("Reply when people message @fujian_helper_bot")).toBeTruthy();
    // Disconnect action in the header.
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    // Solid (non-dashed) border once connected.
    const card = container.querySelector("section");
    expect(card?.className).not.toContain("border-dashed");
  });
});

describe("ConnectionDetailBody — Telegram reference (personal-account slot)", () => {
  function withSession(
    sessionState: GrantState,
    sessionDisplay?: Partial<GrantDisplay>,
  ): ConnectionCard {
    return cardFor(
      [
        connection({
          connectionKind: "telegram",
          grants: { bot: "authorized" },
          display: { bot: grantDisplay({ handle: "@mybot" }) },
        }),
        connection({
          connectionKind: "telegram_user",
          grants: { session: sessionState },
          ...(sessionDisplay ? { display: { session: grantDisplay(sessionDisplay) } } : {}),
        }),
      ],
      "telegram",
    );
  }

  it("shows distinct neutral avatars for the connected Telegram bot and personal account", () => {
    const { container } = renderBody(withSession("authorized", { displayName: "Ada" }));

    for (const [identity, glyph] of [
      ["@mybot", "bot"],
      ["Ada", "user"],
    ]) {
      const frame = screen.getByText(identity).closest("section");
      const avatar = frame?.querySelector("[data-slot=avatar]");
      const fallback = avatar?.querySelector(
        "[data-slot=avatar-fallback].rounded-full.bg-surface-muted.text-surface-muted-foreground",
      );
      expect(avatar?.classList.contains("size-9")).toBe(true);
      expect(fallback?.querySelector(`svg.lucide-${glyph}`)).toBeTruthy();
    }
    expect(container.querySelector("div.h-9.w-9.rounded-8[aria-hidden=true]")).toBeNull();
  });

  it("keeps the personal-account slot secondary when neither Telegram slot is connected", () => {
    const telegram = cardFor(
      [
        connection({ connectionKind: "telegram", grants: { bot: "unauthorized" } }),
        connection({ connectionKind: "telegram_user", grants: { session: "unauthorized" } }),
      ],
      "telegram",
    );
    renderBody(telegram);

    const [botConnect, accountConnect] = screen.getAllByRole("button", { name: "Connect" });
    expect(botConnect.getAttribute("data-variant")).toBe("default");
    expect(botConnect.getAttribute("data-size")).toBe("md");

    expect(accountConnect.getAttribute("data-variant")).toBe("outline");
    expect(accountConnect.getAttribute("data-size")).toBe("sm");
    expect(screen.getByText("Available to add")).toBeTruthy();
    expect(screen.getByText("Adding it lets your agent also")).toBeTruthy();
  });

  it('unconnected session: an "Available to add" dashed card with the secondary heading, + bullets, privacy note, and the generic setup entry point', () => {
    renderBody(withSession("unauthorized"));

    // The "Available to add" section label appears above the secondary slot.
    expect(screen.getByText("Available to add")).toBeTruthy();
    // Static title + subtitle.
    expect(screen.getByText("Your account")).toBeTruthy();
    expect(screen.getByText("Sign in with your phone number.")).toBeTruthy();
    // Secondary heading (it's an add-on to the already-connected bot).
    expect(screen.getByText("Adding it lets your agent also")).toBeTruthy();
    expect(
      screen.getByText("Send messages from your account — reach suppliers and customers as you"),
    ).toBeTruthy();
    // The lock privacy note.
    expect(
      screen.getByText(
        "Encrypted, stored only on your instance, visible in Telegram's active sessions. Disconnect anytime.",
      ),
    ).toBeTruthy();
    // The phone-code/2FA form is server-authored by the setup — before
    // it starts, the card offers the generic Connect entry point.
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
  });

  it("connected session: the account name is the title with a Disconnect, and ✓ bullets", () => {
    // The account identity is the grant profile's folded display (with no
    // bespoke status route); the login secrets never cross to the client.
    renderBody(withSession("authorized", { displayName: "Ada", handle: "@ada" }));

    expect(screen.getByText("Ada")).toBeTruthy();
    const botFrame = screen.getByText("@mybot").closest("section");
    const personalFrame = screen.getByText("Ada").closest("section");
    expect(screen.getByText("@ada").closest("section")).toBe(personalFrame);
    expect(screen.getByText("Bot").closest(".border-border")).toBe(botFrame);
    expect(screen.getByText("Personal account").closest(".border-border")).toBe(personalFrame);
    expect(botFrame?.querySelector("[data-slot=card]")).toBeNull();
    expect(personalFrame?.querySelector("[data-slot=card]")).toBeNull();
    // Two Disconnect buttons now (bot + session); the session card shows ✓ bullets.
    expect(screen.getAllByRole("button", { name: "Disconnect" }).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("Read and summarize your chats and groups")).toBeTruthy();
    // No "Available to add" label — the slot is connected, not addable.
    expect(screen.queryByText("Available to add")).toBeNull();
  });
});

describe("ConnectionDetailBody — OAuth single-slot cards", () => {
  it("github (unconnected): + bullets incl. the watch bullet, privacy note, and the Continue ceremony", () => {
    const github = cardFor(
      [
        connection({
          connectionKind: "github",
          grants: { user: "unauthorized" },
          connect: oauthConnect("github"),
        }),
      ],
      "github",
    );
    renderBody(github);

    // Sole slot renders bare — no title echo of the dialog header.
    expect(screen.queryByText("Your GitHub account")).toBeNull();
    expect(screen.getByText("This connection will let your agent")).toBeTruthy();
    expect(
      screen.getByText(
        "Work with your repositories, issues, pull requests, and project boards as you",
      ),
    ).toBeTruthy();
    // The watch bullet is github-only.
    expect(screen.getByText("React when something happens in your repositories")).toBeTruthy();
    // OAuth privacy note.
    expect(
      screen.getByText("You approve access on GitHub; you can disconnect here anytime."),
    ).toBeTruthy();
    expect(screen.getByText("Connect")).toBeTruthy();
  });

  it("google (unconnected): no watch bullet for a non-allowlisted service", () => {
    const google = cardFor(
      [
        connection({
          connectionKind: "google",
          grants: { user: "unauthorized" },
          connect: oauthConnect("google"),
        }),
      ],
      "google",
    );
    renderBody(google);

    expect(
      screen.getByText("Read your Gmail, and send messages only after you approve each one"),
    ).toBeTruthy();
    expect(screen.queryByText("React when something happens in your repositories")).toBeNull();
  });

  it("github (connected): ✓ bullets, the account identity + email, and Reconnect + Disconnect", () => {
    const github = cardFor(
      [
        connection({
          connectionKind: "github",
          grants: { user: "authorized" },
          display: {
            user: grantDisplay({ displayName: "Ada Lovelace", email: "ada@example.com" }),
          },
          connect: oauthConnect("github"),
        }),
      ],
      "github",
    );
    renderBody(github);

    expect(screen.getByText("This connection lets your agent")).toBeTruthy();
    // The connected identity is the card title; the email is the connected
    // subtitle (it adds information beyond the title).
    expect(screen.getAllByText("Ada Lovelace").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("ada@example.com")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });
});

describe("ConnectionDetailBody — the one GitHub card", () => {
  function githubCard(grants: { github?: GrantState; github_app?: GrantState }) {
    const card = buildConnectionCards([
      connection({
        connectionKind: "github",
        ...(grants.github
          ? { grants: { user: grants.github } }
          : { id: null, grants: { user: "unauthorized" } }),
        display: { user: grantDisplay({ displayName: "Ada Lovelace" }) },
        connect: oauthConnect("github"),
      }),
      connection({
        connectionKind: "github_app",
        ...(grants.github_app
          ? { grants: { user: grants.github_app } }
          : { id: null, grants: { user: "unauthorized" } }),
        display: { user: grantDisplay({ displayName: "Ada Lovelace" }) },
        connect: oauthConnect("github_app"),
      }),
    ]).find((entry) => entry.route === "github");
    if (!card) throw new Error("no GitHub card");
    return card;
  }

  it("leads with the GitHub App, and keeps the OAuth app folded under Advanced until opened", async () => {
    renderBody(githubCard({}));

    expect(
      screen.getByText("Work with the repositories where you install Rome's GitHub App, as you"),
    ).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Connect" })).toHaveLength(1);
    const advanced = screen.getByRole("button", { name: "Advanced" });
    expect(advanced.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/Connect your whole account with OAuth/)).toBeNull();

    await userEvent.click(advanced);

    expect(advanced.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/Connect your whole account with OAuth/)).toBeTruthy();
    expect(
      screen.getByText(
        "Work with your repositories, issues, pull requests, and project boards as you",
      ),
    ).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Connect" })).toHaveLength(2);
  });

  it("keeps the GitHub App's section mounted when connecting it takes Advanced away", () => {
    const view = renderBody(githubCard({}));
    const bullet = screen.getByText(
      "Work with the repositories where you install Rome's GitHub App, as you",
    );

    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ConnectionDetailBody
            card={githubCard({ github_app: "authorized" })}
            composio={null}
            onRefresh={() => {}}
            onFlash={() => {}}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.queryByRole("button", { name: "Advanced" })).toBeNull();
    expect(
      screen.getByText("Work with the repositories where you install Rome's GitHub App, as you"),
    ).toBe(bullet);
  });

  it("says which way a connected guardian connected, with no Advanced", () => {
    renderBody(githubCard({ github: "authorized" }));
    expect(screen.getByText("Connected with OAuth (whole account)")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Advanced" })).toBeNull();
    cleanup();

    renderBody(githubCard({ github_app: "authorized" }));
    expect(screen.getByText("Connected with Rome's GitHub App (by repository)")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Advanced" })).toBeNull();
  });
});

describe("ConnectionDetailBody — the one Discord card", () => {
  const app = (grant: GrantState | null) =>
    connection({
      connectionKind: "discord_app",
      ...(grant
        ? { channel: "discord_app", grants: { bot: grant } }
        : { id: null, grants: { bot: "unauthorized" } }),
    });
  const bot = (id: string | null, channel: string | null, name: string | null = null) =>
    connection({
      connectionKind: "discord",
      id,
      channel,
      grants: { bot: id ? "authorized" : "unauthorized" },
      display: { bot: name ? grantDisplay({ displayName: name }) : null },
      severalAccounts: true,
    });
  const discordCard = (connections: ApiConnection[]) => cardFor(connections, "discord_app");
  const toggle = () => screen.getByRole("button", { name: "Connect your own Discord bot" });

  beforeEach(() => {
    mockCeremonyFetch({ "/api/connections/discord-app/servers": { servers: [], users: [] } });
  });

  it("keeps the own bot folded under Rome's bot while it is not connected", async () => {
    renderBody(discordCard([app(null), bot(null, null)]));

    expect(screen.getByRole("button", { name: "Link Discord" })).toBeTruthy();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();

    await userEvent.click(toggle());

    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Reply when people message this account in your servers")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
  });

  it("opens by itself while an own bot is connected, beside Rome's bot", async () => {
    renderBody(discordCard([app("authorized"), bot("b1", "discord", "Mochi")]));

    expect(await screen.findByText("Servers")).toBeTruthy();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Mochi")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });

  it("lists each own bot, with Add another account only under the last", () => {
    const card = discordCard([
      app(null),
      bot("b1", "discord", "Mochi"),
      bot("b2", "ch-2", "Scout"),
    ]);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ConnectionDetailBody
            card={card}
            composio={null}
            onRefresh={() => {}}
            onFlash={() => {}}
            onOpenAccount={() => {}}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByText("Mochi")).toBeTruthy();
    expect(screen.getByText("Scout")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Disconnect" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Add another account" })).toHaveLength(1);
  });
});

describe("ConnectionDetailBody — remaining channels", () => {
  const officialDiscord = (state: "authorized" | "degraded") =>
    cardFor(
      [
        connection({
          connectionKind: "discord_app",
          grants: { bot: state },
          display: { bot: grantDisplay({ displayName: "Rome Discord" }) },
        }),
      ],
      "discord_app",
    );

  it("names no account for a working official Discord app, and keeps Disconnect in its menu", async () => {
    mockCeremonyFetch({ "/api/connections/discord-app/servers": { servers: [], users: [] } });
    renderBody(officialDiscord("authorized"));

    expect(await screen.findByText("Servers")).toBeTruthy();
    expect(screen.queryByText("Rome Discord")).toBeNull();
    expect(screen.queryByRole("button", { name: /Disconnect/ })).toBeNull();
    expect(screen.getByRole("button", { name: "More" })).toBeTruthy();
  });

  it("shows the official app avatar and both actions for a broken official Discord app", async () => {
    mockCeremonyFetch({ "/api/connections/discord-app/servers": { servers: [], users: [] } });
    renderBody(officialDiscord("degraded"));

    const summary = screen.getByText("Rome Discord").closest("[data-slot=card]");
    expect(
      summary?.querySelector("[data-slot=avatar-fallback] svg.lucide-app-window"),
    ).toBeTruthy();
    expect(summary?.querySelector("div.h-9.w-9.rounded-8[aria-hidden=true]")).toBeNull();
    expect(await screen.findByRole("button", { name: "Disconnect" })).toBeTruthy();
  });

  it("whatsapp: bot-slot card with its bullets and the generic setup entry point", () => {
    const whatsapp = cardFor(
      [connection({ connectionKind: "whatsapp", grants: { session: "unauthorized" } })],
      "whatsapp",
    );
    renderBody(whatsapp);

    // Sole slot renders bare — no title echo of the dialog header.
    expect(screen.queryByText("Your WhatsApp")).toBeNull();
    expect(screen.getByText("Reply when people message you on WhatsApp")).toBeTruthy();
    // The setup replaces the bespoke QR/pairing ceremony: the card
    // offers the generic Connect entry point until a setup is started.
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
  });

  it("discord: single bot-slot card, bullets, and the setup connect action", () => {
    const discord = cardFor(
      [connection({ connectionKind: "discord", grants: { bot: "unauthorized" } })],
      "discord",
    );
    renderBody(discord);

    expect(discord.slots.map((slot) => slot.key)).toEqual(["bot"]);
    // Sole slot renders bare — no title echo of the dialog header.
    expect(screen.queryByText("Your agent's Discord account")).toBeNull();
    expect(screen.getByText("Reply when people message this account in your servers")).toBeTruthy();
    // The token form is server-authored by the setup — before it
    // starts, the card offers the connect action only.
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
  });

  it("email: bot-slot card with its bullets and the Connect setup", () => {
    const email = cardFor(
      [connection({ connectionKind: "email", grants: { inbox: "unauthorized" } })],
      "email",
    );
    renderBody(email);

    expect(screen.getByText("Email your agent and it replies")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
  });

  it("does not render the same enablement bullet twice in a dialog", () => {
    const telegram = cardFor(
      [
        connection({
          connectionKind: "telegram",
          grants: { bot: "authorized" },
          display: { bot: grantDisplay({ handle: "@mybot" }) },
        }),
      ],
      "telegram",
    );
    const { container } = renderBody(telegram);

    const bullet = "Reply when people message @mybot";
    expect(within(container).getAllByText(bullet)).toHaveLength(1);
  });
});

describe("ConnectionDetailBody — accounts", () => {
  function feishu(overrides: Partial<ApiConnection> = {}): ApiConnection {
    return connection({
      connectionKind: "feishu",
      channel: "feishu",
      grants: { app: "authorized" },
      display: { app: grantDisplay({ displayName: "Support Bot" }) },
      capabilities: {
        chat: { state: "unlocked" },
        act: { state: "unsupported" },
        watch: { state: "unsupported" },
      },
      severalAccounts: true,
      ...overrides,
    });
  }

  type FetchCall = { url: string; method: string; body: unknown };

  function renderAccountBody(
    card: ConnectionCard,
    handlers: {
      onRefresh?: () => void;
      onFlash?: (message: string) => void;
      onOpenAccount?: (connectionId: string) => void;
    } = {},
  ) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = (shown: ConnectionCard) => (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ConnectionDetailBody
            card={shown}
            composio={null}
            onRefresh={handlers.onRefresh ?? (() => {})}
            onFlash={handlers.onFlash ?? (() => {})}
            onOpenAccount={handlers.onOpenAccount}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const result = render(tree(card));
    return { ...result, rerenderCard: (next: ConnectionCard) => result.rerender(tree(next)) };
  }

  it.each([
    "cli_a1b2c3",
    "Ops Bot",
  ])("shows a Feishu handle of %s only when distinct from the title", (handle) => {
    renderBody(
      cardFor(
        [feishu({ display: { app: grantDisplay({ displayName: "Ops Bot", handle }) } })],
        "feishu",
      ),
    );

    const summary = screen.getByText("Ops Bot").closest("[data-slot=card]");
    expect(summary).toBeTruthy();
    if (handle !== "Ops Bot") {
      expect(summary?.contains(screen.getByText(handle))).toBe(true);
    }
  });

  it("shows the account's agent, read-only", () => {
    renderAccountBody(cardFor([feishu({ agent: "sales:agent" })], "feishu"));

    expect(screen.getByText("sales:agent")).toBeTruthy();
    expect(screen.getByText("Speaks as this account")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("shows main by its short name", () => {
    renderAccountBody(cardFor([feishu({ agent: "main" })], "feishu"));

    expect(screen.getByText("main")).toBeTruthy();
  });

  it("shows an account with no agent", () => {
    renderAccountBody(cardFor([feishu()], "feishu"));

    expect(screen.getByText("No agent")).toBeTruthy();
  });

  it("shows no agent for a kind of connection core reports takes none", () => {
    renderAccountBody(cardFor([feishu({ agent: "sales:agent", link: null })], "feishu"));

    expect(screen.queryByText("sales:agent")).toBeNull();
  });

  it("hides the agent until the server reports links", () => {
    const { agent: _omitted, ...older } = feishu();
    renderAccountBody(cardFor([older], "feishu"), { onOpenAccount: rs.fn() });
    expect(screen.queryByText("No agent")).toBeNull();
    expect(screen.getByRole("button", { name: "Add another account" })).toBeTruthy();
  });

  /** Answer the new account's setup start as connected at once, naming
   *  `connectionId` when given, and record each call. */
  function mockNewAccountSetup(connectionId?: string) {
    const calls: FetchCall[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.endsWith("/setup") && method === "POST") {
        const grant = connectionId ? { connectionId } : {};
        return new Response(
          JSON.stringify({
            cid: "cid-new",
            state: { status: "done", grant },
            reattached: false,
          }),
          { status: 200 },
        );
      }
      if (url === "/api/approvals") return new Response("[]", { status: 200 });
      return new Response("{}", { status: 200 });
    });
    return calls;
  }

  it("opens the connect flow for a new account, and creates nothing until it connects", async () => {
    const calls = mockNewAccountSetup("conn-feishu-2");
    const onRefresh = rs.fn();
    const onOpenAccount = rs.fn();
    renderAccountBody(cardFor([feishu()], "feishu"), { onRefresh, onOpenAccount });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Add another account" }));
    expect(screen.getByText("New account")).toBeTruthy();
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() => expect(onOpenAccount).toHaveBeenCalledWith("conn-feishu-2"));
    // Opening the account refetches, so the card does not refresh first.
    expect(onRefresh).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.method === "POST")).toEqual([
      {
        url: "/api/connections/feishu/grants/app/setup",
        method: "POST",
        body: { force: false, another: true, returnOrigin: window.location.origin },
      },
    ]);
  });

  it("says the account was connected when it cannot be opened yet", async () => {
    mockNewAccountSetup("conn-feishu-2");
    const onOpenAccount = rs.fn(async () => {
      throw new Error("not listed");
    });
    renderAccountBody(cardFor([feishu()], "feishu"), { onOpenAccount });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Add another account" }));
    await user.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith("Account connected. Find it in the Connections list."),
    );
  });

  it("does not open an account when core does not name the one it connected", async () => {
    mockNewAccountSetup();
    const onRefresh = rs.fn();
    const onOpenAccount = rs.fn();
    renderAccountBody(cardFor([feishu()], "feishu"), { onRefresh, onOpenAccount });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Add another account" }));
    await user.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith("Account connected. Find it in the Connections list."),
    );
    expect(onOpenAccount).not.toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalled();
  });

  it("closes the new account's connect flow on Cancel", async () => {
    mockNewAccountSetup();
    renderAccountBody(cardFor([feishu()], "feishu"), { onOpenAccount: rs.fn() });
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Add another account" }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByText("New account")).toBeNull();
    expect(screen.getByRole("button", { name: "Add another account" })).toBeTruthy();
  });

  it("hides the account controls until the Talk is connected", () => {
    renderAccountBody(cardFor([feishu({ grants: { app: "unauthorized" } })], "feishu"), {
      onOpenAccount: rs.fn(),
    });
    expect(screen.queryByText("No agent")).toBeNull();
    expect(screen.queryByRole("button", { name: "Add another account" })).toBeNull();
  });

  it("offers no second account when the server omits severalAccounts", () => {
    const { severalAccounts: _omitted, ...older } = feishu();
    renderAccountBody(cardFor([older], "feishu"), { onOpenAccount: rs.fn() });
    expect(screen.queryByRole("button", { name: "Add another account" })).toBeNull();
  });

  it("offers no second account for a service that holds one", () => {
    renderAccountBody(cardFor([feishu({ severalAccounts: false })], "feishu"), {
      onOpenAccount: rs.fn(),
    });
    expect(screen.queryByRole("button", { name: "Add another account" })).toBeNull();
  });
});

describe("ConnectionDetailBody — App Connection Access & Audit", () => {
  it("shows access for a provider with brokered operations and pages and filters its audit log", async () => {
    const card = cardFor(
      [connection({ connectionKind: "github", grants: { user: "authorized" } })],
      "github",
    );
    const connectionId = card.slots[0].connectionId!;
    const endpoint = `/api/app-connection-access/connections/${connectionId}`;
    const detail: ConnectionAppAccessDto = {
      connection: { connectionId, connectionKind: "github", label: "GitHub" },
      identities: [
        {
          identity: "account",
          actState: "available",
          operations: [{ name: "github.issue.get", sideEffect: "read-only" }],
        },
      ],
      policies: [],
    };
    const recent: AppConnectionAccessAuditEntryDto = {
      seq: 10,
      appId: "app-a",
      connectionId,
      identity: "account",
      operation: "github.issue.get",
      accessRevision: 1,
      approval: "not_required",
      executionId: "exec-10",
      requestIdHash: null,
      status: "provider_error",
      createdAt: "2026-11-26T00:00:00Z",
    };
    const older = {
      ...recent,
      seq: 9,
      appId: "app-b",
      operation: "retired.operation",
      approval: "approved",
      status: "succeeded",
      executionId: "exec-9",
      requestIdHash: "hash-9",
    };
    mockCeremonyFetch({
      [`${endpoint}/audit?beforeSeq=10`]: { entries: [older], nextBeforeSeq: null },
      [`${endpoint}/audit?appId=app-a`]: { entries: [recent], nextBeforeSeq: null },
      [`${endpoint}/audit`]: { entries: [recent], nextBeforeSeq: 10 },
      [endpoint]: detail,
      "/api/apps": { apps: [{ id: "app-a", displayName: "App A", isEnabled: true }] },
    });
    const user = userEvent.setup();
    renderBody(card);
    const section = await screen.findByRole("region", { name: "App Access" });
    expect(await within(section).findByText("No authorized apps yet")).toBeTruthy();
    await user.click(within(section).getByRole("radio", { name: "Activity" }));
    const audit = within(section);
    const firstRow = await audit.findByRole("button", { name: /App A · github\.issue\.get/ });
    expect(audit.getByText("Read-only")).toBeTruthy();
    await user.click(firstRow);
    expect(audit.getByText("Error code · provider_error")).toBeTruthy();
    await user.click(audit.getByRole("button", { name: "Load more" }));
    const secondRow = await audit.findByRole("button", { name: /app-b · retired\.operation/ });
    expect(audit.getByText("Unknown")).toBeTruthy();
    await user.click(secondRow);
    expect(audit.getByText(/Request hash · hash-9/)).toBeTruthy();
    expect(audit.queryByRole("button", { name: "Load more" })).toBeNull();
    audit.getByRole("combobox", { name: "App" }).focus();
    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    await waitFor(() => expect(audit.queryByText(/app-b · retired\.operation/)).toBeNull());
    expect(await audit.findByText(/App A · github\.issue\.get/)).toBeTruthy();
    expect(rs.mocked(globalThis.fetch).mock.calls.map(([url]) => String(url))).toContain(
      `${endpoint}/audit?appId=app-a`,
    );
  });

  it("omits App Access without fetching when rendered outside a QueryClientProvider", () => {
    const fetchSpy = rs.spyOn(globalThis, "fetch");
    const discord = cardFor(
      [
        connection({
          id: "storybook-discord",
          connectionKind: "discord",
          grants: { bot: "authorized" },
          display: { bot: grantDisplay({ displayName: "Rome Bot" }) },
        }),
      ],
      "discord",
    );
    render(
      <MemoryRouter>
        <ConnectionDetailBody
          card={discord}
          composio={null}
          onRefresh={() => {}}
          onFlash={() => {}}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "App Access" })).toBeNull();
    expect(
      fetchSpy.mock.calls
        .map(([url]) => String(url))
        .filter((url) => url.includes("/api/app-connection-access/")),
    ).toEqual([]);
  });
});
