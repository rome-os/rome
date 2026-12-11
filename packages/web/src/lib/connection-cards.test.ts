import { KIND_LABELS } from "@/test/kind-labels";
import { describe, expect, it } from "@rstest/core";
import {
  accountCard,
  accountLine,
  composioCard,
  isConnectedCard,
  kindCard,
  listedAccountCard,
  listsAccounts,
  resolveRoute,
  sortKinds,
  viewRoute,
} from "@/lib/connection-cards";
import type { ApiConnection, GrantDisplay } from "@/lib/connections-api";
import { stateOfGrants } from "@/test/connection-state";
import { accountOf, kindOf } from "@/test/kinds";

/**
 * The presentation adapter over `GET /api/connections`: kinds in display
 * order, the view a route opens, and the card a detail draws an account with.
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
    kindLabel: KIND_LABELS[overrides.connectionKind] ?? overrides.connectionKind,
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

describe("accountCard", () => {
  it("puts each grant on a slot, with its setup, identity and state", () => {
    const card = accountCard(
      conn({
        connectionKind: "discord",
        grants: { bot: "authorized" },
        display: { bot: display({ handle: "rome#4417" }) },
        setups: { bot: "cid-123" },
      }),
      "conn-discord",
    );
    expect(card.slots).toEqual([
      expect.objectContaining({
        key: "bot",
        connectionId: "conn-discord",
        grant: "bot",
        state: "working",
        identity: "rome#4417",
        activeSetupCid: "cid-123",
      }),
    ]);
    expect(card.kind).toBe("channel");
  });

  it("draws the OAuth kinds with their user slot, Shopify's store grant included", () => {
    for (const kind of ["github", "github_app", "google", "shopify"]) {
      const card = accountCard(
        conn({ connectionKind: kind, grants: { store: "authorized" } }),
        kind,
      );
      expect(card.kind).toBe("oauth");
      expect(card.slots[0]?.key).toBe("user");
    }
  });

  it("folds the slot identity as displayName, else handle, else email", () => {
    const card = accountCard(
      conn({
        connectionKind: "email",
        grants: { inbox: "authorized" },
        display: { inbox: display({ email: "a@b.c" }) },
      }),
      "email",
    );
    expect(card.slots[0]?.identity).toBe("a@b.c");
  });
});

describe("kindCard", () => {
  const telegram = conn({
    connectionKind: "telegram",
    id: "conn-1",
    grants: { bot: "authorized" },
  });
  const placeholder = conn({
    connectionKind: "telegram",
    id: null,
    grants: { bot: "unauthorized" },
  });

  it("draws a kind of one account with that account's connection, named as the kind", () => {
    const kind = kindOf("telegram", { accounts: [accountOf("conn-1")] });
    const card = kindCard(kind, [placeholder, telegram]);
    expect(card?.slots[0]?.connectionId).toBe("conn-1");
    expect(card?.route).toBe("telegram");
    expect(card?.label).toBe("Telegram");
    expect(isConnectedCard(card!)).toBe(true);
  });

  it("draws a kind with no account with the placeholder core lists", () => {
    const card = kindCard(kindOf("telegram"), [placeholder]);
    expect(card?.slots[0]?.connectionId).toBeNull();
    expect(isConnectedCard(card!)).toBe(false);
  });

  it("puts the kind's other ways under Advanced", () => {
    const kind = kindOf("github_app", { otherWays: [kindOf("github")] });
    const card = kindCard(kind, [
      conn({ connectionKind: "github_app", id: null, grants: { user: "unauthorized" } }),
      conn({ connectionKind: "github", id: null, grants: { user: "unauthorized" } }),
    ]);
    expect(card?.advanced?.map((other) => other.service)).toEqual(["github"]);
  });

  it("is null when the connections do not hold the kind", () => {
    expect(kindCard(kindOf("feishu"), [])).toBeNull();
  });
});

describe("listedAccountCard", () => {
  it("names one account of several by the kind and the account", () => {
    const kind = kindOf("telegram", {
      accounts: [
        accountOf("conn-1", { name: "Rome" }),
        accountOf("conn-2", { handle: "@ops_bot" }),
      ],
    });
    const connections = [
      conn({ connectionKind: "telegram", id: "conn-1", grants: { bot: "authorized" } }),
      conn({ connectionKind: "telegram", id: "conn-2", grants: { bot: "authorized" } }),
    ];
    expect(listedAccountCard({ kind, account: kind.accounts[1]! }, connections)?.label).toBe(
      "Telegram · @ops_bot",
    );
  });
});

describe("resolveRoute", () => {
  const telegram = kindOf("telegram", {
    accounts: [accountOf("conn-1"), accountOf("conn-2")],
  });
  const email = kindOf("email", { accounts: [accountOf("conn-email")] });
  const github = kindOf("github_app", { otherWays: [kindOf("github")] });
  const kinds = [telegram, email, github];
  const connections = [conn({ connectionKind: "email", id: "conn-email", channel: "email-ch" })];

  it("opens a kind at its own route", () => {
    expect(resolveRoute(kinds, connections, "telegram")).toEqual({ kind: telegram, account: null });
  });

  it("opens one account of a kind of several by its id", () => {
    const view = resolveRoute(kinds, connections, "conn-2");
    expect(view).toEqual({ kind: telegram, account: telegram.accounts[1] });
    expect(viewRoute(view!)).toBe("conn-2");
  });

  it("opens the kind for the account of a kind of one, by its id or its channel", () => {
    expect(resolveRoute(kinds, connections, "conn-email")).toEqual({ kind: email, account: null });
    expect(resolveRoute(kinds, connections, "email-ch")).toEqual({ kind: email, account: null });
  });

  it("opens the kind that shows another as one of its ways", () => {
    expect(viewRoute(resolveRoute(kinds, connections, "github")!)).toBe("github_app");
  });

  it("is null for a route nothing holds", () => {
    expect(resolveRoute(kinds, connections, "nope")).toBeNull();
  });
});

describe("listsAccounts", () => {
  it("lists the accounts of a kind of several, and of every Composio kind", () => {
    expect(listsAccounts(kindOf("telegram", { accounts: [accountOf("a")] }))).toBe(false);
    expect(listsAccounts(kindOf("telegram", { accounts: [accountOf("a"), accountOf("b")] }))).toBe(
      true,
    );
    expect(listsAccounts(kindOf("composio:gmail", { accounts: [accountOf("a")] }))).toBe(true);
  });
});

describe("sortKinds", () => {
  it("puts Rome's kinds in display order, then the rest by name", () => {
    const sorted = sortKinds([
      kindOf("composio:notion", { name: "Notion" }),
      kindOf("github_app"),
      kindOf("telegram_user"),
      kindOf("composio:dropbox", { name: "Dropbox" }),
      kindOf("telegram"),
    ]);
    expect(sorted.map((kind) => kind.kind)).toEqual([
      "telegram",
      "telegram_user",
      "github_app",
      "composio:dropbox",
      "composio:notion",
    ]);
  });
});

describe("accountLine", () => {
  it("joins the name and handle, once each", () => {
    expect(accountLine(accountOf("a", { name: "Rome", handle: "@rome_bot" }))).toBe(
      "Rome · @rome_bot",
    );
    expect(accountLine(accountOf("a", { name: "Rome", handle: "Rome" }))).toBe("Rome");
    expect(accountLine(accountOf("a"))).toBeNull();
  });
});

describe("composioCard", () => {
  it("reads the Composio sign-in as the slot's state", () => {
    expect(composioCard(null).slots[0]?.state).toBeNull();
    expect(
      composioCard({
        installed: true,
        loggedIn: true,
        loginPending: false,
        webUrl: null,
        orgId: null,
        testUserId: null,
        error: null,
      }).slots[0]?.state,
    ).toBe("working");
  });
});
