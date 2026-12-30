import { describe, expect, it } from "@rstest/core";
import type { ConnectionStatus } from "../../connections/status.js";
import { composioKindEntries, kindEntries } from "./connection-kinds.js";
import type { ConnectionView } from "./connections.js";

function view(
  connectionKind: string,
  overrides: Partial<ConnectionView> & { status?: ConnectionStatus | null } = {},
): ConnectionView {
  return {
    id: null,
    connectionKind,
    service: connectionKind,
    label: connectionKind,
    kindLabel: connectionKind.toUpperCase(),
    state: null,
    grants: {},
    display: {},
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    chatRules: [],
    chatRuleDefaults: null,
    channel: null,
    platform: null,
    account: null,
    link: null,
    status: null,
    ...overrides,
  } as ConnectionView;
}

const working: ConnectionStatus = { state: "working" };
const broken: ConnectionStatus = { state: "broken", reason: "access-refused" };

const account = (kind: string, id: string, status: ConnectionStatus, extra = {}) =>
  view(kind, { id, status, state: status.state === "broken" ? "broken" : "working", ...extra });

const offered = { offers: () => true };

describe("kindEntries", () => {
  it("offers a kind with no account through its start path", () => {
    const [telegram] = kindEntries([view("telegram")], offered);
    expect(telegram).toMatchObject({
      kind: "telegram",
      name: "TELEGRAM",
      origin: "rome",
      status: null,
      connect: { start: "/api/connections/telegram/start" },
      accounts: [],
    });
  });

  it("puts every account of a kind in one entry, and shows the one that most needs the guardian", () => {
    const [telegram] = kindEntries(
      [
        account("telegram", "c1", working),
        account("telegram", "c2", broken, {
          display: {
            bot: { displayName: "Sales", handle: "@sales_bot", email: null, avatarUrl: null },
          },
        }),
      ],
      offered,
    );
    expect(telegram!.status).toEqual(broken);
    expect(telegram!.connect).toEqual({ start: "/api/connections/telegram/start" });
    expect(telegram!.accounts).toEqual([
      { id: "c1", name: null, handle: null, status: working },
      {
        id: "c2",
        name: "Sales",
        handle: "@sales_bot",
        status: broken,
        reconnect: { start: "/api/connections/c2/start" },
      },
    ]);
  });

  it("offers no new account where this Rome offers none, and still lists the one it has", () => {
    const [gmail] = kindEntries([account("google", "g1", working)], { offers: () => false });
    expect(gmail!.connect).toBeNull();
  });

  it("says why a kind cannot be connected on this Rome", () => {
    const [gmail] = kindEntries(
      [
        view("google", {
          connect: { url: null, available: false, unavailableReason: "No Rome Cloud." },
        }),
      ],
      offered,
    );
    expect(gmail!.connect).toEqual({ unavailable: "No Rome Cloud." });
  });

  it("lists no account a disconnect kept with no access", () => {
    const [gmail] = kindEntries([view("google", { id: "g1", status: null })], offered);
    expect(gmail!.accounts).toEqual([]);
  });

  describe("GitHub's two kinds", () => {
    it("offers the whole-account kind under Rome's GitHub App while neither is connected", () => {
      const entries = kindEntries([view("github"), view("github_app")], offered);
      expect(entries.map((entry) => entry.kind)).toEqual(["github_app"]);
      expect(entries[0]!.otherWays?.map((entry) => entry.kind)).toEqual(["github"]);
      expect(entries[0]!.name).toBe("GitHub");
      expect(entries[0]!.otherWays?.[0]!.name).toBe("GitHub (whole account)");
    });

    it("offers the way without an account under the one that has it", () => {
      const [byOAuth, ...rest] = kindEntries(
        [account("github", "h1", working), view("github_app")],
        offered,
      );
      expect(rest).toEqual([]);
      expect(byOAuth).toMatchObject({
        kind: "github",
        otherWays: [{ kind: "github_app", name: "GITHUB_APP" }],
      });
      const [byApp] = kindEntries([view("github"), account("github_app", "a1", working)], offered);
      expect(byApp).toMatchObject({
        kind: "github_app",
        otherWays: [{ kind: "github", name: "GitHub (whole account)" }],
      });
    });

    it("names the tile GitHub whichever way is connected", () => {
      const byApp = kindEntries([view("github"), account("github_app", "a1", working)], offered);
      expect(byApp.map((entry) => [entry.kind, entry.name])).toEqual([["github_app", "GitHub"]]);
      const byOAuth = kindEntries([account("github", "h1", working), view("github_app")], offered);
      expect(byOAuth.map((entry) => [entry.kind, entry.name])).toEqual([["github", "GitHub"]]);
    });

    it("keeps each kind's own name when both have an account", () => {
      const entries = kindEntries(
        [account("github", "h1", working), account("github_app", "a1", working)],
        offered,
      );
      expect(entries.map((entry) => [entry.kind, entry.name])).toEqual([
        ["github", "GITHUB"],
        ["github_app", "GITHUB_APP"],
      ]);
    });
  });

  it("says where a kind is connected and managed when not every client can", () => {
    const rules = {
      offers: (kind: string) => kind !== "line",
      finishesOn: (kind: string) =>
        kind === "line"
          ? ("web" as const)
          : kind === "whatsapp"
            ? ("computer" as const)
            : undefined,
    };
    const [line, whatsapp, gmail] = kindEntries(
      [account("line", "l1", broken), view("whatsapp"), account("google", "g1", working)],
      rules,
    );
    // Kept on a kind with no connect left to mark, and not on its starts.
    expect(line!.connect).toBeNull();
    expect(line!.finishesOn).toBe("web");
    expect(line!.accounts[0]!.reconnect).toEqual({ start: "/api/connections/l1/start" });
    expect(whatsapp!.finishesOn).toBe("computer");
    expect(whatsapp!.connect).toEqual({ start: "/api/connections/whatsapp/start" });
    expect(gmail).not.toHaveProperty("finishesOn");
  });

  it("marks an account Rome is still asking the platform about, and only that one", () => {
    const [app] = kindEntries([account("github_app", "a1", working, { checking: true })], offered);
    expect(app!.accounts).toEqual([
      { id: "a1", name: null, handle: null, status: working, checking: true },
    ]);
    const [settled] = kindEntries([account("github_app", "a1", working)], offered);
    expect(settled!.accounts[0]).not.toHaveProperty("checking");
  });

  it("passes on an account's settings to check and its chat link, and leaves out an empty list", () => {
    const toCheck = { id: "line.groups", params: {}, text: "In X, make sure Y", url: null };
    const chatLink = { url: "https://line.me/R/ti/p/@rome", qr: "data:image/png;base64,AA" };
    const [line] = kindEntries(
      [account("line", "l1", working, { settingsToCheck: [toCheck], chatLink })],
      offered,
    );
    expect(line!.accounts[0]).toMatchObject({ settingsToCheck: [toCheck], chatLink });
    const [bare] = kindEntries([account("line", "l1", working, { settingsToCheck: [] })], offered);
    expect(bare!.accounts[0]).not.toHaveProperty("settingsToCheck");
  });

  it("passes on the communities an account is in, and leaves out an empty list", () => {
    const communities = [
      { id: "5", name: "Wall Street" },
      { id: "6", name: "Rome Lab" },
    ];
    const [discord] = kindEntries(
      [account("discord_app", "d1", working, { communities })],
      offered,
    );
    expect(discord!.accounts[0]).toMatchObject({ communities });
    const [bare] = kindEntries(
      [account("discord_app", "d1", working, { communities: [] })],
      offered,
    );
    expect(bare!.accounts[0]).not.toHaveProperty("communities");
  });

  it("says what Rome reaches of an account, where the guardian limits it", () => {
    const url = "https://github.com/apps/rome-os/installations/new";
    const ada = {
      login: "ada",
      allRepositories: false,
      repositories: ["site"],
      repositoryCount: 4,
    } as NonNullable<NonNullable<ConnectionView["install"]>["accounts"]>[number];
    const reach = (
      install: Partial<ConnectionView["install"]>,
      status: ConnectionStatus = working,
    ) =>
      kindEntries(
        [
          account("github_app", "a1", status, {
            install: { url, installations: 1, accounts: [ada], ...install },
          }),
        ],
        offered,
      )[0]!.accounts[0]!.reach;
    expect(reach({})).toEqual({
      of: "repositories",
      parts: [{ owner: null, chosen: { names: ["site"], more: 3 } }],
      change: { url },
    });
    // With none picked the status asks for it, and a broken account reaches nothing.
    expect(reach({ installations: 0, accounts: [] })).toBeUndefined();
    expect(reach({}, broken)).toBeUndefined();

    const [notion] = kindEntries([account("notion", "n1", working)], offered);
    expect(notion?.accounts[0]?.reach).toEqual({
      of: "pages",
      parts: [],
      change: { start: "/api/connections/n1/start" },
    });
  });

  describe("a kind this Rome does not offer, such as a deprecated one", () => {
    const notOffered = { offers: (kind: string) => kind !== "discord" };

    it("is not listed while it has no account, even with an account kept with no access", () => {
      const entries = kindEntries([view("discord", { id: "d1", status: null })], notOffered);
      expect(entries).toEqual([]);
    });

    it("lists its accounts but offers no new one", () => {
      const [discord] = kindEntries([account("discord", "d1", working)], notOffered);
      expect(discord!.connect).toBeNull();
      expect(discord!.accounts).toHaveLength(1);
    });
  });

  it("lists the kinds in display order, then any other kind by name", () => {
    const entries = kindEntries(
      [view("zulip"), view("shopify"), view("acme"), view("telegram_user"), view("telegram")],
      offered,
    );
    expect(entries.map((entry) => entry.kind)).toEqual([
      "telegram",
      "telegram_user",
      "shopify",
      "acme",
      "zulip",
    ]);
  });
});

describe("composioKindEntries", () => {
  const linearOf = (entries: ReturnType<typeof composioKindEntries>) =>
    entries.find((entry) => entry.kind === "composio:linear")!;

  it("lists each offered service, with no account and no way to connect while Composio is unreachable", () => {
    const entries = composioKindEntries({ ready: false, reason: "Rome Cloud is not linked." });
    expect(entries.map((entry) => entry.kind)).not.toContain("composio:gmail");
    expect(linearOf(entries)).toMatchObject({
      name: "Linear",
      origin: "composio",
      status: null,
      connect: { unavailable: "Rome Cloud is not linked." },
      accounts: [],
    });
    expect(linearOf(entries).icon.url).toMatch(/^\/service-icons\/glyph-linear\.png/);
  });

  it("offers a service with no account through its start path", () => {
    const linear = linearOf(composioKindEntries({ ready: true, accounts: [] }));
    expect(linear.connect).toEqual({ start: "/api/connections/composio%3Alinear/start" });
  });

  it("shows a connected service's account, and offers no second", () => {
    const linear = linearOf(
      composioKindEntries({
        ready: true,
        accounts: [{ toolkit: "linear", status: "ACTIVE" }],
      }),
    );
    expect(linear).toMatchObject({ status: working, connect: null });
    expect(linear.accounts).toEqual([
      { id: "composio:linear", name: null, handle: null, status: working },
    ]);
  });

  it("marks an account Composio can no longer use as broken, fixed by connecting again", () => {
    for (const status of ["EXPIRED", "INACTIVE", "REVOKED"]) {
      const linear = linearOf(
        composioKindEntries({
          ready: true,
          accounts: [{ toolkit: "linear", status }],
        }),
      );
      expect(linear.status).toEqual(broken);
      expect(linear.accounts[0]!.reconnect).toEqual({
        start: "/api/connections/composio%3Alinear/start",
      });
    }
  });

  it("lists a leftover account on a service Rome connects itself, with no way to connect again", () => {
    for (const toolkit of ["gmail", "notion"]) {
      const leftover = composioKindEntries({
        ready: true,
        accounts: [{ toolkit, status: "EXPIRED" }],
      }).find((entry) => entry.kind === `composio:${toolkit}`)!;
      expect(leftover).toMatchObject({ status: broken, connect: null });
      expect(leftover.accounts[0]!.reconnect).toBeUndefined();
    }
  });

  it("does not offer a service Rome connects itself to anyone without an account there", () => {
    const kinds = composioKindEntries({ ready: true, accounts: [] }).map((entry) => entry.kind);
    expect(kinds).not.toContain("composio:notion");
  });
});
