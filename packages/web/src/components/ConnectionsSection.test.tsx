// @rstest-environment jsdom
import { KIND_LABELS } from "@/test/kind-labels";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";
import { ConnectionsSection } from "@/components/ConnectionsSection";
import SettingsDialog from "@/pages/SettingsDialog";
import type {
  ApiConnection,
  ConnectionsView,
  GrantDisplay,
  GrantState,
  Kind,
} from "@/lib/connections-api";
import { stateOfGrants, statusOfState } from "@/test/connection-state";
import { accountOf, kindOf, kindsOf } from "@/test/kinds";

rs.mock("sonner", () => ({
  toast: Object.assign(rs.fn(), { success: rs.fn(), error: rs.fn() }),
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

/** Every request the section made, as `METHOD url`. */
let requests: string[];

beforeEach(() => {
  requests = [];
  // Opening a detail mounts ceremony cards that self-fetch their transient
  // status. None of these tests assert it, so a minimal ok JSON keeps them
  // quiet.
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    requests.push(`${init?.method ?? "GET"} ${String(input)}`);
    return new Response(String(input) === "/api/approvals" ? "[]" : "{}", { status: 200 });
  });
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function grantDisplay(overrides: Partial<GrantDisplay> = {}): GrantDisplay {
  return { displayName: null, handle: null, email: null, avatarUrl: null, ...overrides };
}

function connection(
  overrides: Partial<ApiConnection> & Pick<ApiConnection, "connectionKind">,
): ApiConnection {
  return {
    id: `conn-${overrides.connectionKind}`,
    connectsThrough: "setup",
    label: overrides.connectionKind,
    kindLabel: KIND_LABELS[overrides.connectionKind] ?? overrides.connectionKind,
    state: overrides.id === null ? null : stateOfGrants(overrides.grants ?? {}),
    status: statusOfState(overrides.id === null ? null : stateOfGrants(overrides.grants ?? {})),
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
    ...overrides,
  };
}

function telegramBot(
  state: GrantState,
  handle: string | null = null,
  id = "conn-telegram",
): ApiConnection {
  return connection({
    connectionKind: "telegram",
    severalAccounts: true,
    id: state === "unauthorized" ? null : id,
    grants: { bot: state },
    display: { bot: handle ? grantDisplay({ displayName: "Rome", handle }) : null },
  });
}

function oauth(
  service: "github" | "github_app" | "google",
  state: GrantState = "unauthorized",
  display: GrantDisplay | null = null,
): ApiConnection {
  return connection({
    connectionKind: service,
    connectsThrough: "sign-in",
    id: state === "unauthorized" ? null : `conn-${service}`,
    grants: { user: state },
    display: { user: display },
    connect: { url: `https://oauth/${service}`, available: true, unavailableReason: null },
  });
}

const NOTION = kindOf("composio:notion", { name: "Notion" });
const CALENDAR = kindOf("composio:googlecalendar", {
  name: "Calendar",
  accounts: [accountOf("composio:googlecalendar", { name: "Calendar" })],
});

type Refresh = (backgroundRefresh?: boolean) => Promise<ConnectionsView | null>;

function section(
  connections: ApiConnection[],
  {
    kinds = kindsOf(connections),
    addByUrl,
    onRefresh = rs.fn(async () => null),
    onFlash = rs.fn(),
  }: {
    kinds?: Kind[];
    addByUrl?: { start: string };
    onRefresh?: Refresh;
    onFlash?: (message: string) => void;
  } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ConnectionsSection
          kinds={kinds}
          connections={connections}
          addByUrl={addByUrl}
          loading={false}
          error={null}
          onRefresh={onRefresh}
          onFlash={onFlash}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function renderSection(...args: Parameters<typeof section>) {
  return render(section(...args));
}

/** Leaves the open detail pane by its back button. */
const goBack = () =>
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Connections" }));

const attentionList = () => screen.getByRole("region", { name: "Needs attention" });
const connectedList = () => screen.getByRole("region", { name: /^Connected/ });
const addList = () => screen.getByRole("region", { name: "Add a connection" });
const moreList = () => screen.getByRole("region", { name: "More services" });
/** The tile of `kind`. */
const tile = (kind: string) => document.querySelector<HTMLElement>(`[data-card="${kind}"]`)!;
/** The kinds a list shows, in order. */
const kindsIn = (region: HTMLElement) =>
  Array.from(region.querySelectorAll<HTMLElement>("[data-card]")).map((card) =>
    card.getAttribute("data-card"),
  );

async function openMoreServices() {
  fireEvent.click(await screen.findByRole("button", { name: "More services" }));
}

describe("ConnectionsSection — tiles", () => {
  it("draws one tile per kind core lists, in its order, each with its mark", () => {
    renderSection([], {
      kinds: [
        kindOf("google"),
        kindOf("telegram_user"),
        kindOf("telegram", { icon: { url: "/service-icons/brand-telegram.png" } }),
      ],
    });
    expect(kindsIn(addList())).toEqual(["google", "telegram_user", "telegram"]);
    expect(tile("telegram").querySelector("img")?.getAttribute("src")).toBe(
      "/service-icons/brand-telegram.png",
    );
  });

  it("gives Telegram's bot and the guardian's own account a tile each", () => {
    renderSection([
      telegramBot("authorized", "@rome_bot"),
      connection({
        connectionKind: "telegram_user",
        grants: { session: "authorized" },
        display: { session: grantDisplay({ displayName: "Ada" }) },
      }),
    ]);
    expect(kindsIn(connectedList())).toEqual(["telegram", "telegram_user"]);
  });

  it("puts a kind with no account under Add with its Connect, which starts where core says", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      return new Response(
        JSON.stringify({ cid: "cid-1", state: { status: "done", grant: {} }, reattached: false }),
        { status: 200 },
      );
    });
    const onRefresh = rs.fn(async () => null);
    renderSection([], { kinds: [kindOf("google")], onRefresh });

    fireEvent.click(within(addList()).getByRole("button", { name: "Connect Gmail" }));

    await waitFor(() => expect(onRefresh).toHaveBeenCalledWith(true));
    expect(requests).toContain("POST /api/connections/google/start");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("draws Discord's Connect with no arrow in the list, as every other tile", () => {
    renderSection([], { kinds: [kindOf("google"), kindOf("discord_app")] });
    const [gmail, discord] = within(addList()).getAllByRole("button", { name: /^Connect / });
    expect(discord.innerHTML).toBe(gmail.innerHTML);
  });

  it("offers no Connect where core says none can be added, and says why in the detail where the host cannot", () => {
    renderSection([], {
      kinds: [
        kindOf("discord", { connect: null }),
        kindOf("shopify", { connect: { unavailable: "Shopify is not set up on this host." } }),
      ],
    });
    expect(within(tile("discord")).queryByRole("button", { name: /^Connect/ })).toBeNull();
    expect(within(tile("shopify")).queryByRole("button", { name: /^Connect/ })).toBeNull();
    expect(within(tile("shopify")).queryByText("Shopify is not set up on this host.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Shopify" }));
    expect(screen.getByText("Shopify is not set up on this host.")).toBeTruthy();
  });

  it("opens a kind's detail from its name under Add, beside its Connect", () => {
    renderSection([oauth("google")]);
    fireEvent.click(within(tile("google")).getByRole("button", { name: "Open Gmail" }));
    expect(screen.getByRole("dialog", { name: "Gmail" })).toBeTruthy();
  });
});

describe("ConnectionsSection — one account", () => {
  it("shows only the kind's name on the tile, under Connected while it works", () => {
    renderSection([telegramBot("authorized", "@rome_bot")]);
    const card = within(connectedList()).getByRole("button", { name: "Open Telegram bot" });
    expect(card).toBeTruthy();
    expect(within(tile("telegram")).queryByText(/@rome_bot/)).toBeNull();
    expect(within(tile("telegram")).getAllByRole("button")).toEqual([card]);
    expect(screen.queryByRole("region", { name: "Needs attention" })).toBeNull();
  });

  it("resolves a broken account from its tile, through its detail", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      return new Response(
        JSON.stringify({ cid: "cid-1", state: { status: "done", grant: {} }, reattached: false }),
        { status: 200 },
      );
    });
    const onRefresh = rs.fn(async () => null);
    renderSection([oauth("github", "degraded", grantDisplay({ displayName: "Ada" }))], {
      onRefresh,
    });

    expect(within(tile("github")).queryByRole("button", { name: /^Reconnect/ })).toBeNull();
    fireEvent.click(within(tile("github")).getByRole("button", { name: "Resolve GitHub" }));
    fireEvent.click(screen.getByRole("button", { name: /^Reconnect/ }));

    await waitFor(() => expect(onRefresh).toHaveBeenCalledWith(true));
    expect(requests).toContain("POST /api/connections/conn-github/grants/user/setup");
  });

  it("says why a broken account cannot be given access again in its detail, not on its tile", () => {
    renderSection([], {
      kinds: [
        kindOf("github", {
          accounts: [
            accountOf("conn-github", {
              status: { state: "broken", reason: "access-refused" },
              reconnect: { unavailable: "Rome Cloud is down." },
            }),
          ],
        }),
      ],
    });
    expect(within(tile("github")).queryByText("Rome Cloud is down.")).toBeNull();
    expect(within(tile("github")).queryByRole("button", { name: /^Reconnect/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open GitHub" }));
    expect(screen.getByText("Rome Cloud is down.")).toBeTruthy();
  });

  it("opens what an account needs set up from its tile, each linked to where it is done", () => {
    renderSection([], {
      kinds: [
        kindOf("github_app", {
          accounts: [
            accountOf("conn-github_app", {
              name: "Ada",
              status: {
                state: "needs-setup",
                settings: [
                  {
                    id: "install",
                    params: {},
                    text: "Install Rome's GitHub App on a repository.",
                    url: "https://github.com/apps/rome-os/installations/new",
                  },
                ],
              },
            }),
          ],
        }),
      ],
    });
    expect(within(tile("github_app")).queryByRole("link")).toBeNull();
    fireEvent.click(
      within(tile("github_app")).getByRole("button", { name: "Resolve GitHub (by repository)" }),
    );
    const link = screen.getByRole("link", { name: "Install Rome's GitHub App on a repository." });
    expect(link.getAttribute("href")).toBe("https://github.com/apps/rome-os/installations/new");
  });

  it("shows no account badge on a tile or in its detail", () => {
    renderSection([telegramBot("authorized", "@rome_bot")]);
    fireEvent.click(screen.getByRole("button", { name: "Open Telegram bot" }));
    for (const badge of ["Bot", "Personal account", "Official app", "Agent inbox", "Store"]) {
      expect(screen.queryByText(badge)).toBeNull();
    }
  });
});

describe("ConnectionsSection — several accounts", () => {
  const second = () => telegramBot("degraded", "@ops_bot", "conn-telegram-2");

  it("shows only the kind's name and Resolve while one of them needs the guardian", () => {
    renderSection([telegramBot("authorized", "@rome_bot"), second()]);

    const card = within(attentionList()).getByRole("button", { name: "Open Telegram bot" });
    // No account count, and no account on the tile.
    expect(card.textContent).not.toMatch(/\d|rome_bot|ops_bot/);
    const resolve = within(tile("telegram")).getByRole("button", { name: "Resolve Telegram bot" });
    expect(within(tile("telegram")).getAllByRole("button")).toEqual([card, resolve]);
  });

  it("shows no dot while every account works", () => {
    renderSection([
      telegramBot("authorized", "@rome_bot"),
      telegramBot("authorized", "@ops_bot", "conn-telegram-2"),
    ]);
    const card = within(connectedList()).getByRole("button", { name: "Open Telegram bot" });
    expect(within(card).queryByText("Working")).toBeNull();
    expect(card.querySelector(".bg-warning")).toBeNull();
  });

  it("lists each account in the detail, with its status, fix and Disconnect", async () => {
    const onRefresh = rs.fn(async () => null);
    renderSection([telegramBot("authorized", "@rome_bot"), second()], { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: "Open Telegram bot" }));

    const pane = screen.getByRole("dialog", { name: "Telegram bot" });
    const rows = within(pane).getAllByRole("button", { name: /^Open Rome/ });
    expect(rows).toHaveLength(2);
    expect(within(pane).getByText("@ops_bot")).toBeTruthy();
    expect(within(pane).getByRole("button", { name: "Reconnect Telegram bot" })).toBeTruthy();
    expect(within(pane).getByRole("button", { name: "Add another account" })).toBeTruthy();

    fireEvent.click(within(pane).getAllByRole("button", { name: "Disconnect" })[1]!);
    const confirm = screen.getByRole("dialog", { name: "Disconnect Rome (@ops_bot)?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(onRefresh).toHaveBeenCalledWith(true));
    expect(requests).toContain("DELETE /api/connections/conn-telegram-2");
  });

  it("says in a row's confirm that Rome stops answering in a linked account's chats, which keep their history", () => {
    renderSection([telegramBot("authorized", "@rome_bot"), { ...second(), link: "own_account" }]);
    fireEvent.click(screen.getByRole("button", { name: "Open Telegram bot" }));
    const pane = screen.getByRole("dialog", { name: "Telegram bot" });

    fireEvent.click(within(pane).getAllByRole("button", { name: "Disconnect" })[1]!);
    const confirm = screen.getByRole("dialog", { name: "Disconnect Rome (@ops_bot)?" });
    expect(within(confirm).getByText(/stops answering in its chats/)).toBeTruthy();
    expect(within(confirm).getByText(/chats keep their history/)).toBeTruthy();
  });

  it.each([
    "google",
    "microsoft",
  ] as const)("says in a %s row's confirm that the mail stays in the mailbox", (kind) => {
    const mailbox = (id: string, email: string) =>
      connection({
        connectionKind: kind,
        connectsThrough: "sign-in",
        severalAccounts: true,
        id,
        grants: { user: "authorized" },
        display: { user: grantDisplay({ displayName: email, email }) },
      });
    renderSection([mailbox(`${kind}-1`, "a@example.com"), mailbox(`${kind}-2`, "b@example.com")]);
    fireEvent.click(screen.getByRole("button", { name: `Open ${KIND_LABELS[kind] ?? kind}` }));
    const pane = screen.getAllByRole("dialog").at(-1)!;

    fireEvent.click(within(pane).getAllByRole("button", { name: "Disconnect" })[1]!);
    const confirm = screen.getAllByRole("dialog").at(-1)!;
    expect(within(confirm).getByText(/mail itself stays in your mailbox/)).toBeTruthy();
    expect(within(confirm).queryByText(/deleted/)).toBeNull();
  });

  it("says a disconnect failed and offers it again when the request never reaches Rome", async () => {
    const onFlash = rs.fn();
    renderSection([telegramBot("authorized", "@rome_bot"), second()], { onFlash });
    rs.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    fireEvent.click(screen.getByRole("button", { name: "Open Telegram bot" }));
    const pane = screen.getByRole("dialog", { name: "Telegram bot" });

    fireEvent.click(within(pane).getAllByRole("button", { name: "Disconnect" })[1]!);
    const confirm = screen.getByRole("dialog", { name: "Disconnect Rome (@ops_bot)?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(onFlash).toHaveBeenCalledWith("Failed to disconnect."));
    const again = within(pane).getAllByRole("button", {
      name: "Disconnect",
    })[1] as HTMLButtonElement;
    expect(again.disabled).toBe(false);
  });

  it("opens one account's own detail from its row", () => {
    renderSection([telegramBot("authorized", "@rome_bot"), second()]);
    fireEvent.click(screen.getByRole("button", { name: "Open Telegram bot" }));
    fireEvent.click(
      within(screen.getByRole("dialog")).getAllByRole("button", { name: "Open Rome" })[0]!,
    );
    expect(screen.getByRole("dialog", { name: "Telegram bot · Rome" })).toBeTruthy();
  });

  it("offers no other account where core says none can be added", () => {
    const connections = [telegramBot("authorized", "@rome_bot"), second()];
    renderSection(connections, { kinds: kindsOf(connections, { closed: ["telegram"] }) });
    fireEvent.click(screen.getByRole("button", { name: "Open Telegram bot" }));
    expect(screen.queryByRole("button", { name: "Add another account" })).toBeNull();
  });
});

describe("ConnectionsSection — adding an account", () => {
  function feishu(id: string, name: string): ApiConnection {
    return connection({
      connectionKind: "feishu",
      severalAccounts: true,
      id,
      channel: id,
      grants: { app: "authorized" },
      display: { app: grantDisplay({ displayName: name }) },
    });
  }
  const first = feishu("conn-feishu", "Support Bot");
  const added = feishu("conn-feishu-2", "Sales Bot");
  const view = (connections: ApiConnection[]) => ({ kinds: kindsOf(connections), connections });

  beforeEach(() => {
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (String(input).endsWith("/start") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            cid: "cid-new",
            state: { status: "done", grant: { connectionId: added.id } },
            reattached: false,
          }),
          { status: 200 },
        );
      }
      return new Response(String(input) === "/api/approvals" ? "[]" : "{}", { status: 200 });
    });
  });

  it("moves the pane to the new account once the refreshed lists have it", async () => {
    const onRefresh = rs.fn(async () => view([first, added]));
    const shown = renderSection([first], { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: "Open Feishu" }));
    fireEvent.click(screen.getByRole("button", { name: "Add another account" }));

    await waitFor(() => expect(onRefresh).toHaveBeenCalledWith(true));
    // The parent re-renders with the refreshed lists, as SettingsTabPage does.
    shown.rerender(section([first, added], { onRefresh }));
    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "Feishu · Sales Bot" })).toBeTruthy(),
    );
  });

  it("keeps the pane where it is when the new account is not listed yet", async () => {
    const onRefresh = rs.fn(async () => view([first]));
    renderSection([first], { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: "Open Feishu" }));
    fireEvent.click(screen.getByRole("button", { name: "Add another account" }));

    await waitFor(() => expect(onRefresh).toHaveBeenCalledWith(true));
    expect(screen.getByRole("dialog", { name: "Feishu" })).toBeTruthy();
  });

  it("leaves the pane closed when the guardian closed it during the add", async () => {
    let finish: (lists: ConnectionsView) => void = () => {};
    const onRefresh = rs.fn(
      () =>
        new Promise<ConnectionsView | null>((resolve) => {
          finish = resolve;
        }),
    );
    const shown = renderSection([first], { onRefresh });
    fireEvent.click(screen.getByRole("button", { name: "Open Feishu" }));
    fireEvent.click(screen.getByRole("button", { name: "Add another account" }));
    await waitFor(() => expect(onRefresh).toHaveBeenCalledWith(true));

    goBack();
    finish(view([first, added]));
    shown.rerender(section([first, added], { onRefresh }));

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("ConnectionsSection — GitHub", () => {
  it("shows one tile, with the whole-account way under Advanced in its detail", () => {
    renderSection([oauth("github_app"), oauth("github")]);
    expect(kindsIn(addList())).toEqual(["github_app"]);
    fireEvent.click(screen.getByRole("button", { name: "Open GitHub" }));
    expect(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Advanced" }),
    ).toBeTruthy();
  });

  it("finds the tile by the name of its other way", () => {
    renderSection([oauth("github_app"), oauth("github")]);
    fireEvent.change(screen.getByLabelText("Search connections"), {
      target: { value: "github" },
    });
    expect(kindsIn(addList())).toEqual(["github_app"]);
  });
});

describe("ConnectionsSection — search", () => {
  const mixed = () => [
    telegramBot("authorized", "@rome_bot"),
    oauth("google"),
    connection({ connectionKind: "email", id: null, grants: { inbox: "unauthorized" } }),
  ];

  it("matches names and accounts in every list, and what a kind does only under Add", () => {
    renderSection(mixed());
    const input = screen.getByLabelText("Search connections");

    fireEvent.change(input, { target: { value: "rome_bot" } });
    expect(kindsIn(connectedList())).toEqual(["telegram"]);
    expect(screen.queryByRole("region", { name: "Add a connection" })).toBeNull();

    // Email's detail says its agent replies to email, and Gmail's that it
    // sends replies.
    fireEvent.change(input, { target: { value: "replies" } });
    expect(kindsIn(addList()).sort()).toEqual(["email", "google"]);
  });

  it("matches every line of what a kind does, not only the first", () => {
    renderSection(mixed());
    // Gmail's first line is about reading; sending is on its second.
    fireEvent.change(screen.getByLabelText("Search connections"), {
      target: { value: "approve each exact message" },
    });
    expect(kindsIn(addList())).toEqual(["google"]);
  });

  it("says when nothing matches, and clears on Escape", () => {
    renderSection(mixed());
    const input = screen.getByLabelText("Search connections") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "zzz" } });
    expect(screen.getByText(/zzz/)).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
  });
});

describe("ConnectionsSection — Composio", () => {
  it("shows no More services while Composio offers nothing", () => {
    renderSection([oauth("google")]);
    expect(screen.queryByRole("button", { name: "More services" })).toBeNull();
  });

  it("keeps Composio's kinds in More services, closed until opened", async () => {
    renderSection([oauth("google")], {
      kinds: [kindOf("google"), NOTION],
    });
    expect(screen.queryByRole("region", { name: "More services" })).toBeNull();
    await openMoreServices();
    expect(kindsIn(moreList())).toEqual(["composio:notion"]);
    expect(within(moreList()).getByRole("button", { name: "Connect Notion" })).toBeTruthy();
  });

  it("lists a connected Composio kind beside Rome's own", () => {
    renderSection([telegramBot("authorized", "@rome_bot")], {
      kinds: [...kindsOf([telegramBot("authorized", "@rome_bot")]), CALENDAR, NOTION],
    });
    expect(kindsIn(connectedList())).toEqual(["telegram", "composio:googlecalendar"]);
  });

  it("disconnects a Composio account from its detail after confirming", async () => {
    const onRefresh = rs.fn(async () => null);
    renderSection([], { kinds: [CALENDAR], onRefresh });
    fireEvent.click(screen.getByRole("button", { name: "Open Calendar" }));
    const pane = screen.getByRole("dialog", { name: "Calendar" });
    expect(within(pane).queryByRole("button", { name: /^Open/ })).toBeNull();

    fireEvent.click(within(pane).getByRole("button", { name: "Disconnect" }));
    const confirm = screen.getByRole("dialog", { name: "Disconnect Calendar?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(onRefresh).toHaveBeenCalledWith(true));
    expect(requests).toContain("DELETE /api/connections/composio%3Agooglecalendar");
  });

  it("offers Connect, not another account, in a Composio kind's detail with no account", async () => {
    renderSection([], { kinds: [NOTION] });
    await openMoreServices();
    fireEvent.click(within(moreList()).getByRole("button", { name: "Open Notion" }));
    const pane = screen.getByRole("dialog", { name: "Notion" });
    expect(within(pane).getByRole("button", { name: "Connect Notion" })).toBeTruthy();
    expect(within(pane).queryByRole("button", { name: "Add another account" })).toBeNull();
  });

  it("shows a search's matches in More services without opening it", () => {
    renderSection([], { kinds: [NOTION] });
    fireEvent.change(screen.getByLabelText("Search connections"), { target: { value: "notion" } });
    expect(kindsIn(moreList())).toEqual(["composio:notion"]);
  });
});

describe("ConnectionsSection — inside Settings", () => {
  function renderInSettings(connections: ApiConnection[]) {
    const closed = rs.fn();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/settings/connections"]}>
          <SettingsDialog onClose={closed}>
            <ConnectionsSection
              kinds={kindsOf(connections)}
              connections={connections}
              loading={false}
              error={null}
              onRefresh={rs.fn(async () => null)}
              onFlash={rs.fn()}
            />
          </SettingsDialog>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return { closed, settings: screen.getByRole("dialog", { name: "Settings" }) };
  }

  it("opens a tile's detail in place, and Escape returns to the tile", () => {
    const { closed, settings } = renderInSettings([
      oauth("github", "authorized", grantDisplay({ displayName: "Ada" })),
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Open GitHub" }));

    const pane = within(settings).getByRole("dialog", { name: "GitHub" });
    expect(within(pane).getByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(within(settings).queryByRole("region", { name: /^Connected/ })).toBeNull();

    fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
    expect(closed).not.toHaveBeenCalled();
    expect(within(settings).queryByRole("dialog", { name: "GitHub" })).toBeNull();
    expect(document.activeElement).toBe(
      within(connectedList()).getByRole("button", { name: "Open GitHub" }),
    );
  });
});

describe("Services added by URL", () => {
  function added(state: GrantState, account = "Acme"): ApiConnection {
    return connection({
      connectionKind: "mcp.example.com_3f9a2c",
      id: "conn-docs",
      kindLabel: "Company docs",
      host: "mcp.example.com",
      connectsThrough: "sign-in",
      grants: { user: state },
      display: { user: grantDisplay({ displayName: account }) },
    });
  }

  it("ends the lists with a way to connect another service, only where core offers it", () => {
    const { container, rerender } = render(section([oauth("google")]));
    expect(screen.queryByText("Service not listed?")).toBeNull();

    rerender(section([oauth("google")], { addByUrl: { start: "/api/connections/added" } }));
    const button = screen.getByRole("button", { name: "Connect another service" });
    // It is no tile among the services.
    expect(button.closest("[data-card]")).toBeNull();
    expect([...container.querySelectorAll("button")].at(-1)).toBe(button);
  });

  it("offers to connect what a search did not find, from its address when that was pasted", () => {
    render(section([oauth("google")], { addByUrl: { start: "/api/connections/added" } }));
    const search = screen.getByRole("textbox");
    fireEvent.change(search, { target: { value: "Linear" } });
    expect(screen.getAllByText("No service matches “Linear”.")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Connect Linear" }));
    const dialog = screen.getByRole("dialog", { name: "Connect Linear" });
    expect(within(dialog).getByLabelText<HTMLInputElement>("URL").value).toBe("");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    for (const address of ["https://mcp.example.com/mcp", "mcp.example.com/mcp"]) {
      fireEvent.change(search, { target: { value: address } });
      fireEvent.click(screen.getByRole("button", { name: "Connect another service" }));
      expect(screen.getByLabelText<HTMLInputElement>("URL").value).toBe(address);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    }
  });

  it("lists the service it connected from a pasted address once its page is left", async () => {
    const service = added("authorized");
    const google = oauth("google");
    const grant = { connectionId: service.id };
    rs.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(JSON.stringify({ cid: "c", state: { status: "done", grant } })),
    );
    const options = {
      addByUrl: { start: "/api/connections/added" },
      onRefresh: async () => ({
        kinds: kindsOf([google, service]),
        connections: [google, service],
      }),
    };
    const shown = render(section([google], options));
    const pasted = "https://mcp.example.com/mcp";
    fireEvent.change(screen.getByRole("textbox"), { target: { value: pasted } });
    fireEvent.click(screen.getByRole("button", { name: "Connect another service" }));
    fireEvent.submit(screen.getByLabelText<HTMLInputElement>("URL").form!);
    await waitFor(() => expect(screen.queryByLabelText("URL")).toBeNull());
    shown.rerender(section([google, service], options));

    const page = await screen.findByRole("dialog", { name: "Company docs" });
    fireEvent.click(within(page).getByRole("button", { name: "Connections" }));
    expect(screen.getByRole("button", { name: "Open Company docs" })).toBeTruthy();
  });

  it("names the host on the tile, and the account on the service's page", () => {
    render(section([added("authorized")]));
    const tile = screen.getByRole("button", { name: "Open Company docs" });
    expect(tile.textContent).toContain("mcp.example.com");

    fireEvent.click(tile);
    const page = screen.getByRole("dialog", { name: "Company docs" });
    expect(within(page).getByText("mcp.example.com · Acme")).toBeTruthy();
    expect(within(page).getAllByText("Working")).toHaveLength(1);
    expect(within(page).getByRole("button", { name: "Disconnect" })).toBeTruthy();
    // The account has no page of its own.
    expect(within(page).queryByRole("button", { name: /^Open/ })).toBeNull();
    expect(within(page).queryByText(/Sign in to the same account/)).toBeNull();
  });

  it("moves a service that still works to a new address, which has to be given", async () => {
    const bodies: Record<string, unknown>[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      if (init?.method === "POST") bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ cid: "c", state: { status: "done", grant: {} } }));
    });
    render(section([added("authorized")]));
    fireEvent.click(screen.getByRole("button", { name: "Open Company docs" }));
    fireEvent.click(screen.getByRole("button", { name: "Change URL of Company docs" }));

    const dialog = screen.getByRole("dialog", { name: "Change URL of Company docs" });
    const change = within(dialog).getByRole<HTMLButtonElement>("button", { name: "Change URL" });
    expect(change.disabled).toBe(true);
    const address = "https://mcp.example.org/mcp";
    fireEvent.change(within(dialog).getByLabelText("New URL"), { target: { value: address } });
    fireEvent.click(change);
    await waitFor(() => expect(bodies).toMatchObject([{ address }]));
  });

  it.each([
    ["Change URL of Company docs", "authorized"],
    ["Reconnect Company docs", "degraded"],
  ] as const)("cancels %s when its dialog closes before Rome answers", async (action, state) => {
    const cancelled: string[] = [];
    let answer!: (response: Response) => void;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/start")) return new Promise((resolve) => (answer = resolve));
      if (url.endsWith("/cancel")) cancelled.push(url);
      return new Response(JSON.stringify({ state: { status: "cancelled" } }));
    });
    render(section([added(state)]));
    fireEvent.click(screen.getByRole("button", { name: "Open Company docs" }));
    fireEvent.click(screen.getByRole("button", { name: action }));
    const dialog = screen.getByRole("dialog", { name: action });
    const field = within(dialog).queryByRole<HTMLInputElement>("textbox");
    if (field) {
      fireEvent.change(field, { target: { value: "https://mcp.example.org/mcp" } });
      fireEvent.submit(field.form!);
    }
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(cancelled).toEqual([]);

    answer(new Response(JSON.stringify({ cid: "c", state: { status: "presenting" } })));
    await waitFor(() => expect(cancelled).toEqual(["/api/setups/c/cancel"]));
  });

  it("lists what the service lets the agent do, the first ten until asked", () => {
    const [kind] = kindsOf([added("authorized")]);
    const lines = Array.from({ length: 12 }, (_, index) => `Do thing ${index + 1}`);
    renderSection([added("authorized")], { kinds: [{ ...kind!, about: { lines } }] });
    fireEvent.click(screen.getByRole("button", { name: "Open Company docs" }));
    expect(screen.getByText("Do thing 10")).toBeTruthy();
    expect(screen.queryByText("Do thing 11")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show all 12" }));
    expect(screen.getByText("Do thing 12")).toBeTruthy();
  });

  it("leaves out an account named as the service", () => {
    render(section([added("authorized", "Company docs")]));
    fireEvent.click(screen.getByRole("button", { name: "Open Company docs" }));
    const page = screen.getByRole("dialog", { name: "Company docs" });
    expect(within(page).getAllByText("Company docs")).toHaveLength(1);
    expect(within(page).getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });

  it("says which account to sign in to again, unless the service has no sign-in", () => {
    const { unmount } = render(section([added("degraded")]));
    fireEvent.click(screen.getByRole("button", { name: "Open Company docs" }));
    expect(screen.getByText("Sign in to the same account as before: Acme")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect Company docs" }));
    const dialog = screen.getByRole("dialog", { name: "Reconnect Company docs" });
    expect(within(dialog).getByText("Connecting to mcp.example.com…")).toBeTruthy();
    unmount();

    render(section([added("degraded", "Company docs")]));
    fireEvent.click(screen.getByRole("button", { name: "Open Company docs" }));
    expect(screen.queryByText(/Sign in to the same account/)).toBeNull();
  });
});
