// `GET /api/connections` by kind: one entry per kind of connection, with its
// accounts, which the dashboard and the iOS app draw one tile each. Every rule
// about a tile is answered here, so no client works one out:
// docs/design/connections-api.md.

import { serviceIconUrls } from "@rome/api-types/service-icons";
import {
  COMPOSIO_SERVICES,
  type ComposioAccounts,
  composioId,
  SIGN_IN_TO_COMPOSIO,
} from "../../connections/composio/index.js";
import type { ConnectionStatus } from "../../connections/status.js";
import type { ConnectionView } from "./connections.js";

/** How a client starts connecting: POST `start`, or why this Rome cannot. */
export type ConnectStart = { start: string } | { unavailable: string };

export interface AccountEntry {
  id: string;
  /** The account as the platform names it, such as "Rome". */
  name: string | null;
  /** The account's handle, email or number, such as "@rome_guardian_bot". */
  handle: string | null;
  status: ConnectionStatus;
  /** Only on a broken account: what fixes it. */
  reconnect?: ConnectStart;
}

export interface KindEntry {
  kind: string;
  name: string;
  icon: { url: string | null; darkUrl?: string };
  /** Who holds the access the guardian gave: Rome, or Composio. */
  origin: "rome" | "composio";
  /** The state of the account that most needs the guardian; null with no account. */
  status: ConnectionStatus | null;
  /** How to connect a new account; null when no new account can be added. */
  connect: ConnectStart | null;
  /** Another kind that reaches the same account, offered under this one. */
  otherWays?: KindEntry[];
  accounts: AccountEntry[];
}

/** A kind offered under another kind's tile while neither is connected:
 *  GitHub for the whole account, under Rome's GitHub App. The tile takes the
 *  name of the account both reach, and each way says how it connects. */
const OFFERED_UNDER: Record<string, { under: string; tile: string; way: string }> = {
  github: { under: "github_app", tile: "GitHub", way: "GitHub (whole account)" },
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

/**
 * The views, one entry per kind. `excludesOf` names the kinds that cannot be
 * connected beside a kind: once one of them has an account, the kind offers
 * no new account and, with none of its own, is not listed.
 */
export function kindEntries(
  views: ConnectionView[],
  excludesOf: (kind: string) => readonly string[],
): KindEntry[] {
  const byKind = new Map<string, ConnectionView[]>();
  for (const view of views) {
    byKind.set(view.connectionKind, [...(byKind.get(view.connectionKind) ?? []), view]);
  }
  const accountsOf = (kind: string) => (byKind.get(kind) ?? []).filter(hasAccess).map(accountOf);
  const entries = new Map<string, KindEntry>();
  for (const [kind, kindViews] of byKind) {
    const accounts = accountsOf(kind);
    const excluded = excludesOf(kind).some((other) => accountsOf(other).length > 0);
    if (excluded && accounts.length === 0) continue;
    const first = kindViews[0]!;
    const icon = serviceIconUrls(`brand:${kind}`);
    const addable = accounts.length === 0 || first.severalAccounts;
    entries.set(kind, {
      kind,
      name: first.kindLabel,
      icon: { url: icon.iconUrl, ...(icon.iconDarkUrl ? { darkUrl: icon.iconDarkUrl } : {}) },
      origin: "rome",
      status: mostUrgent(accounts),
      connect: !excluded && addable ? startOf(first, kind) : null,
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
  return [...entries.values()];
}

/** Composio counts an account it can no longer use as `EXPIRED`, `INACTIVE`
 *  or `REVOKED`; only reconnecting fixes those. */
const composioStatus = (status: string): ConnectionStatus =>
  status.toUpperCase() === "ACTIVE"
    ? { state: "working" }
    : { state: "broken", reason: "access-refused" };

/** One entry per service Rome offers through Composio, each with Rome's one
 *  account there. Kind and account share the id `composio:<service>`. */
export function composioKindEntries(composio: ComposioAccounts): KindEntry[] {
  return COMPOSIO_SERVICES.map((service) => {
    const id = composioId(service.toolkit);
    const start: ConnectStart = composio.signedIn
      ? { start: startPath(id) }
      : { unavailable: SIGN_IN_TO_COMPOSIO };
    const found = composio.signedIn
      ? composio.accounts.filter((account) => account.toolkit === service.toolkit)
      : [];
    // Rome keeps one account per service; a working one wins over leftovers.
    const account = found.find((a) => a.status.toUpperCase() === "ACTIVE") ?? found[0];
    const accounts: AccountEntry[] = account
      ? [
          {
            id,
            name: null,
            handle: null,
            status: composioStatus(account.status),
            ...(composioStatus(account.status).state === "broken" ? { reconnect: start } : {}),
          },
        ]
      : [];
    const icon = serviceIconUrls(`glyph:${service.glyph}`);
    return {
      kind: id,
      name: service.name,
      icon: { url: icon.iconUrl, ...(icon.iconDarkUrl ? { darkUrl: icon.iconDarkUrl } : {}) },
      origin: "composio",
      status: mostUrgent(accounts),
      connect: accounts.length === 0 ? start : null,
      accounts,
    };
  });
}
