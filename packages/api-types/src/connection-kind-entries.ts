// The rules that turn connections into `GET /api/connections`'s `kinds`: one
// entry per kind of connection, with its accounts, which the dashboard and the
// iOS app draw one tile each. Core answers the route with them and the
// dashboard's mock mode imports them, so the two cannot drift. Every rule
// about a tile is answered here, so no client works one out, the order of the
// tiles included: docs/design/connections.md.

import { serviceIconUrls } from "./service-icons.js";
import type {
  AccountEntry,
  ChatLink,
  Community,
  ConnectionStatus,
  ConnectStart,
  FinishesOn,
  KindEntry,
  NeededSetting,
} from "./connection-kinds.js";

/** What a kind entry is built from: one connection as `GET /api/connections`
 *  lists it, or a kind's placeholder when `id` is null. */
export interface KindSource {
  id: string | null;
  connectionKind: string;
  kindLabel: string;
  /** The service the connection reaches, for a kind whose connections reach
   *  different ones: each service is a tile of its own. */
  serviceName?: string;
  /** Rome keeps mail it collected from the account. */
  keepsMail?: true;
  /** Null for a placeholder, and for a connection with no access. */
  status: ConnectionStatus | null;
  display: Record<
    string,
    { displayName: string | null; handle: string | null; email: string | null } | null
  >;
  /** Whether this Rome can start connecting the kind, and why not. */
  connect: { available: boolean; unavailableReason?: string | null } | null;
  severalAccounts?: boolean;
  /** Whether Rome is still asking the platform how the account stands. */
  checking?: boolean;
  /** Settings Rome cannot read, for the guardian to make sure of. */
  settingsToCheck?: NeededSetting[];
  /** How to open a chat with the account. */
  chatLink?: ChatLink;
  /** The communities the account is in, such as Discord servers. */
  communities?: Community[];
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
}

/** Services Rome connects itself, so it never offers them through Composio
 *  and the guardian sees each service once. An account of one Composio still
 *  holds, such as Gmail from before Rome connected it, or one the agent made
 *  through the Connector app, is still listed, so the guardian can
 *  disconnect it. */
const CONNECTED_BY_ROME = new Set([
  "github",
  "slack",
  "shopify",
  "outlook",
  "gmail",
  "discord",
  "linkedin",
  "notion",
]);

const NAME_OF: Readonly<Record<string, string>> = {
  googlecalendar: "Google Calendar",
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
  }));
}

/** Rome's accounts on Composio, or why Rome cannot reach them. */
export type ComposioAccountsSource =
  | { ready: false; reason: string }
  | { ready: true; accounts: readonly { toolkit: string; status: string }[] };

/** Kinds that cannot be connected beside each other. Both GitHub connections
 *  write GitHub's one token file and `gh` login, so each excludes the other.
 *  Core's registry and connection store, the API and the mock all read this one list. */
export const KIND_EXCLUDES: Readonly<Record<string, readonly string[]>> = {
  github: ["github_app"],
  github_app: ["github"],
};

/** Kinds that reach one account, shown as one tile named after it: GitHub
 *  for the whole account, under Rome's GitHub App. The tile has that name
 *  whichever way is connected. While neither is, the other way is offered
 *  under it, and says how it connects. */
const OFFERED_UNDER: Record<string, { under: string; tile: string; way: string }> = {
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
  "mcp",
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

function accountOf(
  view: KindSource & { id: string; status: ConnectionStatus },
  channelOpen: boolean | undefined,
): AccountEntry {
  const display = Object.values(view.display).find((entry) => entry !== null) ?? null;
  return {
    id: view.id,
    name: display?.displayName ?? null,
    handle: display?.handle ?? display?.email ?? null,
    status: view.status,
    ...(view.status.state === "broken" ? { reconnect: startOf(view, view.id) } : {}),
    ...(view.checking ? { checking: true as const } : {}),
    ...(view.settingsToCheck?.length ? { settingsToCheck: view.settingsToCheck } : {}),
    ...(view.chatLink ? { chatLink: view.chatLink } : {}),
    ...(channelOpen !== undefined ? { channelOpen } : {}),
    ...(view.keepsMail ? { keepsMail: true as const } : {}),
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
  /** The kinds that cannot be connected beside this one. */
  excludesOf: (kind: string) => readonly string[];
  /** Whether this Rome offers the kind at all: false for a deprecated kind
   *  or a provider turned off here. */
  offers: (kind: string) => boolean;
  /** Where a kind is finished when not every client can; undefined, any
   *  client does. */
  finishesOn?: (kind: string) => FinishesOn | undefined;
  /** Whether an account's channel is open; undefined where its kind has none. */
  channelOpen?: (kind: string, id: string) => boolean | undefined;
}

/**
 * The views, one entry per kind, in the order they are listed. A kind offers
 * a new account only where this Rome offers the kind and no kind it excludes
 * has an account; a kind that offers none and has no account is not listed.
 */
export function kindEntries(views: readonly KindSource[], rules: KindRules): KindEntry[] {
  const byKind = new Map<string, KindSource[]>();
  for (const view of views) {
    byKind.set(view.connectionKind, [...(byKind.get(view.connectionKind) ?? []), view]);
  }
  const accountsOf = (kind: string) =>
    (byKind.get(kind) ?? [])
      .filter(hasAccess)
      .map((view) => accountOf(view, rules.channelOpen?.(kind, view.id)));
  const entries = new Map<string, KindEntry>();
  for (const [kind, kindViews] of byKind) {
    // A kind that reaches several services is a tile per service connected,
    // and one of its own that connects the next.
    const services = new Map<string, KindSource[]>();
    for (const view of kindViews)
      if (view.serviceName && hasAccess(view))
        services.set(view.serviceName, [...(services.get(view.serviceName) ?? []), view]);
    for (const [service, views] of services) {
      const slug = service.toLowerCase().replace(/[^a-z0-9]+/g, "-");
      const icon = serviceIconUrls(`glyph:${slug}`);
      const own = views.filter(hasAccess).map((view) => accountOf(view, undefined));
      entries.set(`${kind}:${slug}`, {
        kind: `${kind}:${slug}`,
        name: service,
        icon: { url: icon.iconUrl, ...(icon.iconDarkUrl ? { darkUrl: icon.iconDarkUrl } : {}) },
        origin: "rome",
        status: mostUrgent(own),
        connect: rules.offers(kind) ? startOf(views[0]!, kind) : null,
        accounts: own,
      });
    }
    const accounts = services.size > 0 ? [] : accountsOf(kind);
    const offered =
      rules.offers(kind) && !rules.excludesOf(kind).some((other) => accountsOf(other).length > 0);
    if (!offered && accounts.length === 0) continue;
    const first = kindViews[0]!;
    const icon = serviceIconUrls(`brand:${kind}`);
    const addable = accounts.length === 0 || first.severalAccounts === true;
    const finishesOn = rules.finishesOn?.(kind);
    entries.set(kind, {
      kind,
      name: first.kindLabel,
      icon: { url: icon.iconUrl, ...(icon.iconDarkUrl ? { darkUrl: icon.iconDarkUrl } : {}) },
      origin: "rome",
      status: mostUrgent(accounts),
      connect: offered && addable ? startOf(first, kind) : null,
      accounts,
      ...(finishesOn ? { finishesOn } : {}),
    });
  }
  for (const [kind, { under, tile, way }] of Object.entries(OFFERED_UNDER)) {
    const entry = entries.get(kind);
    const host = entries.get(under);
    const hasAccounts = (shown: KindEntry | undefined) => (shown?.accounts.length ?? 0) > 0;
    // One tile per account both reach: it is named after that account
    // unless both ways have accounts, which then need their own names.
    if (!(hasAccounts(entry) && hasAccounts(host))) {
      if (entry) entries.set(kind, { ...entry, name: tile });
      if (host) entries.set(under, { ...host, name: tile });
    }
    if (!entry || !host || hasAccounts(entry) || hasAccounts(host)) continue;
    entries.delete(kind);
    entries.set(under, {
      ...host,
      name: tile,
      otherWays: [...(host.otherWays ?? []), { ...entry, name: way }],
    });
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
