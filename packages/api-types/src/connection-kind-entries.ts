// The rules that turn connections into `GET /api/connections`'s `kinds`: one
// entry per kind of connection, with its accounts, which the dashboard and the
// iOS app draw one tile each. Core answers the route with them and the
// dashboard's mock mode imports them, so the two cannot drift. Every rule
// about a tile is answered here, so no client works one out:
// docs/design/connections.md. The phone apps also show the tiles in this order,
// while the dashboard sorts its one list by state and name.

import { serviceIconUrls } from "./service-icons.js";
import type {
  AccountEntry,
  AccountReach,
  ChatLink,
  Community,
  ConnectionStatus,
  ConnectStart,
  FinishesOn,
  KindAbout,
  KindEntry,
  NeededSetting,
} from "./connection-kinds.js";

/** What a kind entry is built from: one connection as `GET /api/connections`
 *  lists it, or a kind's placeholder when `id` is null. */
export interface KindSource {
  id: string | null;
  connectionKind: string;
  kindLabel: string;
  /** The host of a service the guardian added by its address, where the next
   *  account signs in. */
  host?: string;
  /** The host this account of it is at. */
  accountHost?: string;
  /** What that service lets the agent do. Rome's own words for a kind come later
   *  (`withAbout`). */
  about?: KindAbout;
  /** Null for a placeholder, and for a connection with no access. */
  status: ConnectionStatus | null;
  display: Record<
    string,
    { displayName: string | null; handle: string | null; email: string | null } | null
  >;
  /** Whether this Rome can start connecting the kind, and why not. */
  connect: { available: boolean; unavailableReason?: string | null } | null;
  /** Whether Rome is still asking the platform how the account stands. */
  checking?: boolean;
  /** Settings Rome cannot read, for the guardian to make sure of. */
  settingsToCheck?: NeededSetting[];
  /** How to open a chat with the account. */
  chatLink?: ChatLink;
  /** The communities the account is in, such as Discord servers. */
  communities?: Community[];
  /** Where Rome's GitHub App is installed, on a connection of it. */
  install?: {
    url: string | null;
    installations: number | null;
    accounts?:
      | readonly {
          login: string;
          allRepositories: boolean;
          repositories: string[] | null;
          repositoryCount: number | null;
        }[]
      | null;
  };
  /** The pages shared with a Notion connection, once Notion listed them. */
  notionPages?: { titles: string[]; count: number; more: boolean };
}

/** A service Composio connects, as Rome lists it. */
export interface ComposioServiceSource {
  /** Composio's name for the service, such as `notion`. */
  toolkit: string;
  name: string;
  /** The service's mark, as `glyph:<id>` names it to `serviceIconUrls`. */
  glyph: string;
  /** Whether Rome connects a new account of it through Composio; false for a
   *  service Rome connects itself. */
  offered: boolean;
  /** Whether agents use the service through Composio; false for one they
   *  reach only through Rome's own connection. */
  usedThroughComposio: boolean;
}

/** Services agents reach only through Rome's own connection. The Connector
 *  app refuses the same ones (`ROME_MANAGED_TOOLKITS`). */
const USED_THROUGH_ROME = ["github", "slack", "shopify", "outlook", "gmail", "notion"];

/** Services Rome connects itself, so it never offers them through Composio
 *  and the guardian sees each service once. An account of one Composio still
 *  holds, such as Gmail from before Rome connected it, or one the agent made
 *  through the Connector app, is still listed, so the guardian can
 *  disconnect it. */
const CONNECTED_BY_ROME = new Set([...USED_THROUGH_ROME, "discord", "linkedin"]);

const NAME_OF: Readonly<Record<string, string>> = {
  googlecalendar: "Google Calendar",
  googledrive: "Google Drive",
  googlesheets: "Google Sheets",
  googledocs: "Google Docs",
  googleslides: "Google Slides",
};

const GLYPH_OF: Readonly<Record<string, string>> = {
  googlecalendar: "calendar",
  googledrive: "drive",
  googlesheets: "sheets",
  googledocs: "docs",
  googleslides: "slides",
  otter_ai_mcp: "otter",
};

/** Rome's Composio services, from the toolkits the Connector supports. Core
 *  reads the Connector's own list; the mock reads its copy of it. */
export function composioServices(
  connectors: readonly { toolkit: string; displayName: string }[],
): ComposioServiceSource[] {
  return connectors.map((connector) => ({
    toolkit: connector.toolkit,
    name: NAME_OF[connector.toolkit] ?? connector.displayName,
    glyph: GLYPH_OF[connector.toolkit] ?? connector.toolkit,
    offered: !CONNECTED_BY_ROME.has(connector.toolkit),
    usedThroughComposio: !USED_THROUGH_ROME.includes(connector.toolkit),
  }));
}

/** Rome's accounts on Composio, or why Rome cannot reach them. */
export type ComposioAccountsSource =
  | { ready: false; reason: string }
  | { ready: true; accounts: readonly { toolkit: string; status: string }[] };

/** Two ways of connecting one service, shown as one tile named after it: GitHub
 *  for the whole account, and Rome's GitHub App. The way without an account is offered
 *  under the other, and the first here under the second while neither has one. Under it,
 *  a way says how it connects. */
const TWO_WAYS: Record<string, { under: string; tile: string; way: string }> = {
  github: { under: "github_app", tile: "GitHub", way: "GitHub (whole account)" },
};

/** The order the kinds are listed in; a kind not named here follows, by name. */
const ORDER = [
  "telegram",
  "telegram_user",
  "line",
  "whatsapp",
  "linkedin",
  "discord_app",
  "discord",
  "email",
  "feishu",
  "slack_app",
  "agents",
  "github",
  "github_app",
  "google",
  "microsoft",
  "notion",
  "shopify",
];

const rank = (kind: string) => {
  const index = ORDER.indexOf(kind);
  return index === -1 ? ORDER.length : index;
};

/** The order kinds are listed in: by `ORDER`, then by name. */
export const compareKinds = (a: KindEntry, b: KindEntry) =>
  rank(a.kind) - rank(b.kind) || a.name.localeCompare(b.name);

/** Broken needs the guardian most, then needs setup. */
const URGENCY: Record<ConnectionStatus["state"], number> = {
  broken: 2,
  "needs-setup": 1,
  working: 0,
};

export const startPath = (idOrKind: string) =>
  `/api/connections/${encodeURIComponent(idOrKind)}/start`;

/** Where a kind or account starts connecting, or why it cannot here. */
function startOf(view: KindSource, target: string): ConnectStart {
  if (view.connect && !view.connect.available) {
    return { unavailable: view.connect.unavailableReason ?? "This Rome cannot connect it." };
  }
  return { start: startPath(target) };
}

function reachOf(view: KindSource & { id: string; status: ConnectionStatus }): AccountReach | null {
  if (view.status.state === "broken") return null;
  if (view.connectionKind === "github_app") return githubReach(view.install);
  if (view.connectionKind === "notion") return notionReach(view.id, view.notionPages);
  return null;
}

function githubReach(install: KindSource["install"]): AccountReach | null {
  // With no installation the account's status says what to do instead.
  if (!install || install.installations === 0) return null;
  const accounts = install.accounts ?? [];
  if (!install.url && accounts.length === 0) return null;
  return {
    of: "repositories",
    parts: accounts.map(({ login, allRepositories, repositories, repositoryCount }) => ({
      owner: accounts.length > 1 ? login : null,
      chosen: allRepositories
        ? "all"
        : repositories?.length
          ? {
              names: repositories,
              more: (repositoryCount ?? repositories.length) - repositories.length,
            }
          : { names: null, more: null },
    })),
    change: install.url ? { url: install.url } : null,
  };
}

function notionReach(id: string, pages: KindSource["notionPages"]): AccountReach {
  // Notion that lists no title but more pages has said nothing to show.
  const said = pages && (pages.titles.length > 0 || !pages.more);
  return {
    of: "pages",
    parts: said
      ? [
          {
            owner: null,
            chosen: {
              names: pages.titles,
              more: pages.more ? null : pages.count - pages.titles.length,
            },
          },
        ]
      : [],
    change: { start: startPath(id) },
  };
}

function accountOf(view: KindSource & { id: string; status: ConnectionStatus }): AccountEntry {
  const display = Object.values(view.display).find((entry) => entry !== null) ?? null;
  const reach = reachOf(view);
  return {
    id: view.id,
    name: display?.displayName ?? null,
    handle: display?.handle ?? display?.email ?? null,
    status: view.status,
    ...(view.accountHost ? { host: view.accountHost } : {}),
    ...(view.status.state === "broken"
      ? { reconnect: startOf(view, view.id) }
      : view.host
        ? { changeAddress: startOf(view, view.id) }
        : {}),
    ...(view.checking ? { checking: true as const } : {}),
    ...(view.settingsToCheck?.length ? { settingsToCheck: view.settingsToCheck } : {}),
    ...(view.chatLink ? { chatLink: view.chatLink } : {}),
    ...(reach ? { reach } : {}),
    ...(view.communities?.length ? { communities: view.communities } : {}),
  };
}

function mostUrgent(accounts: AccountEntry[]): ConnectionStatus | null {
  let worst: ConnectionStatus | null = null;
  for (const { status } of accounts) {
    if (!worst || URGENCY[status.state] > URGENCY[worst.state]) worst = status;
  }
  return worst;
}

const hasAccess = (
  view: KindSource,
): view is KindSource & { id: string; status: ConnectionStatus } =>
  view.id !== null && view.status !== null;

/** What decides whether a kind offers a new account. */
export interface KindRules {
  /** Whether this Rome offers a new account of the kind: false for a deprecated
   *  kind, a provider turned off here, or a connected account of Rome's own. */
  offers: (kind: string) => boolean;
  /** Where a kind is finished when not every client can; undefined, any
   *  client does. */
  finishesOn?: (kind: string) => FinishesOn | undefined;
}

/**
 * The views, one entry per kind, in the order they are listed. A kind offers
 * a new account only where this Rome offers one; a kind that offers none
 * and has no account is not listed.
 */
export function kindEntries(views: readonly KindSource[], rules: KindRules): KindEntry[] {
  const byKind = new Map<string, KindSource[]>();
  for (const view of views) {
    byKind.set(view.connectionKind, [...(byKind.get(view.connectionKind) ?? []), view]);
  }
  const accountsOf = (kind: string) => (byKind.get(kind) ?? []).filter(hasAccess).map(accountOf);
  const entries = new Map<string, KindEntry>();
  for (const [kind, kindViews] of byKind) {
    const accounts = accountsOf(kind);
    const offered = rules.offers(kind);
    if (!offered && accounts.length === 0) continue;
    const first = kindViews[0]!;
    const icon = serviceIconUrls(`brand:${kind}`);
    const finishesOn = rules.finishesOn?.(kind);
    entries.set(kind, {
      kind,
      name: first.kindLabel,
      icon: { url: icon.iconUrl, ...(icon.iconDarkUrl ? { darkUrl: icon.iconDarkUrl } : {}) },
      ...(first.host ? { host: first.host } : {}),
      ...(first.about ? { about: first.about } : {}),
      origin: "rome",
      status: mostUrgent(accounts),
      connect: offered ? startOf(first, kind) : null,
      accounts,
      ...(finishesOn ? { finishesOn } : {}),
    });
  }
  for (const [kind, { under, tile, way }] of Object.entries(TWO_WAYS)) {
    const entry = entries.get(kind);
    const host = entries.get(under);
    const hasAccounts = (shown: KindEntry | undefined) => (shown?.accounts.length ?? 0) > 0;
    // With accounts of both, each keeps its own name, which tells them apart.
    if (hasAccounts(entry) && hasAccounts(host)) continue;
    const [shown, other] = hasAccounts(entry)
      ? [entry, host]
      : [host ?? entry, host && entry && { ...entry, name: way }];
    if (!shown) continue;
    if (other) entries.delete(other.kind);
    entries.set(shown.kind, { ...shown, name: tile, ...(other ? { otherWays: [other] } : {}) });
  }
  return [...entries.values()].sort(compareKinds);
}

/** Composio counts an account it can no longer use as `EXPIRED`, `INACTIVE`
 *  or `REVOKED`; only reconnecting fixes those. */
const composioStatus = (status: string): ConnectionStatus =>
  status.toUpperCase() === "ACTIVE"
    ? { state: "working" }
    : { state: "broken", reason: "access-refused" };

/** One entry per service Rome offers through Composio, each with Rome's one
 *  account there. Kind and account share the id `composio:<service>`. A
 *  service Rome connects itself shows only while a leftover account remains,
 *  so the guardian can disconnect it. */
export function composioKindEntries(
  services: readonly ComposioServiceSource[],
  composio: ComposioAccountsSource,
): KindEntry[] {
  const entries: KindEntry[] = [];
  for (const service of services) {
    const id = `composio:${service.toolkit}`;
    const start: ConnectStart = composio.ready
      ? { start: startPath(id) }
      : { unavailable: composio.reason };
    const found = composio.ready
      ? composio.accounts.filter((account) => account.toolkit === service.toolkit)
      : [];
    // Rome keeps one account per service; a working one wins over leftovers.
    const account = found.find((a) => a.status.toUpperCase() === "ACTIVE") ?? found[0];
    if (!service.offered && !account) continue;
    const accounts: AccountEntry[] = account
      ? [
          {
            id,
            name: null,
            handle: null,
            status: composioStatus(account.status),
            ...(service.offered && composioStatus(account.status).state === "broken"
              ? { reconnect: start }
              : {}),
          },
        ]
      : [];
    const icon = serviceIconUrls(`glyph:${service.glyph}`);
    entries.push({
      kind: id,
      name: service.name,
      icon: { url: icon.iconUrl, ...(icon.iconDarkUrl ? { darkUrl: icon.iconDarkUrl } : {}) },
      origin: "composio",
      status: mostUrgent(accounts),
      connect: accounts.length === 0 ? start : null,
      accounts,
    });
  }
  return entries;
}
