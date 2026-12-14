// `GET /api/connections` by kind: one entry per kind of connection, with its
// accounts, which the dashboard and the iOS app draw one tile each. Every rule
// about a tile is answered here, so no client works one out, the order of the
// tiles included: docs/design/connections.md.

import { serviceIconUrls } from "@rome/api-types/service-icons";
import type {
  AccountEntry,
  ConnectionStatus,
  ConnectStart,
  KindEntry,
} from "@rome/api-types/connection-kinds";
import {
  COMPOSIO_SERVICES,
  type ComposioAccounts,
  composioId,
} from "../../connections/composio/index.js";
import type { ConnectionView } from "./connections.js";

/** A kind offered under another kind's tile while neither is connected:
 *  GitHub for the whole account, under Rome's GitHub App. The tile takes the
 *  name of the account both reach, and each way says how it connects. */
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
  "shopify",
];

const rank = (kind: string) => {
  const index = ORDER.indexOf(kind);
  return index === -1 ? ORDER.length : index;
};

/** Broken needs the guardian most, then needs setup. */
const URGENCY: Record<ConnectionStatus["state"], number> = {
  broken: 2,
  "needs-setup": 1,
  working: 0,
};

export const startPath = (idOrKind: string) =>
  `/api/connections/${encodeURIComponent(idOrKind)}/start`;

/** Where a kind or account starts connecting, or why it cannot here. */
function startOf(view: ConnectionView, target: string): ConnectStart {
  if (view.connect && !view.connect.available) {
    return { unavailable: view.connect.unavailableReason ?? "This Rome cannot connect it." };
  }
  return { start: startPath(target) };
}

function accountOf(view: ConnectionView & { id: string; status: ConnectionStatus }): AccountEntry {
  const display = Object.values(view.display).find((entry) => entry !== null) ?? null;
  return {
    id: view.id,
    name: display?.displayName ?? null,
    handle: display?.handle ?? display?.email ?? null,
    status: view.status,
    ...(view.status.state === "broken" ? { reconnect: startOf(view, view.id) } : {}),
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
  view: ConnectionView,
): view is ConnectionView & { id: string; status: ConnectionStatus } =>
  view.id !== null && view.status !== null;

/** What decides whether a kind offers a new account. */
export interface KindRules {
  /** The kinds that cannot be connected beside this one. */
  excludesOf: (kind: string) => readonly string[];
  /** Whether this Rome offers the kind at all: false for a deprecated kind
   *  or a provider turned off here. */
  offers: (kind: string) => boolean;
}

/**
 * The views, one entry per kind, in the order they are listed. A kind offers
 * a new account only where this Rome offers the kind and no kind it excludes
 * has an account; a kind that offers none and has no account is not listed.
 */
export function kindEntries(views: ConnectionView[], rules: KindRules): KindEntry[] {
  const byKind = new Map<string, ConnectionView[]>();
  for (const view of views) {
    byKind.set(view.connectionKind, [...(byKind.get(view.connectionKind) ?? []), view]);
  }
  const accountsOf = (kind: string) => (byKind.get(kind) ?? []).filter(hasAccess).map(accountOf);
  const entries = new Map<string, KindEntry>();
  for (const [kind, kindViews] of byKind) {
    const accounts = accountsOf(kind);
    const offered =
      rules.offers(kind) && !rules.excludesOf(kind).some((other) => accountsOf(other).length > 0);
    if (!offered && accounts.length === 0) continue;
    const first = kindViews[0]!;
    const icon = serviceIconUrls(`brand:${kind}`);
    const addable = accounts.length === 0 || first.severalAccounts;
    entries.set(kind, {
      kind,
      name: first.kindLabel,
      icon: { url: icon.iconUrl, ...(icon.iconDarkUrl ? { darkUrl: icon.iconDarkUrl } : {}) },
      origin: "rome",
      status: mostUrgent(accounts),
      connect: offered && addable ? startOf(first, kind) : null,
      accounts,
    });
  }
  for (const [kind, { under, tile, way }] of Object.entries(OFFERED_UNDER)) {
    const entry = entries.get(kind);
    const host = entries.get(under);
    if (!entry || !host || entry.accounts.length > 0 || host.accounts.length > 0) continue;
    entries.delete(kind);
    entries.set(under, {
      ...host,
      name: tile,
      otherWays: [...(host.otherWays ?? []), { ...entry, name: way }],
    });
  }
  return [...entries.values()].sort(
    (a, b) => rank(a.kind) - rank(b.kind) || a.name.localeCompare(b.name),
  );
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
export function composioKindEntries(composio: ComposioAccounts): KindEntry[] {
  const entries: KindEntry[] = [];
  for (const service of COMPOSIO_SERVICES) {
    const id = composioId(service.toolkit);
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
