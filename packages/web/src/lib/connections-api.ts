import type { ChatSettingField, ChatSettings } from "@rome/api-types/chat-settings";
/**
 * Client types + fetchers for the registry-native connection surface
 * (`GET /api/connections`). The types mirror the backend's
 * ConnectionView projection verbatim — registry vocabulary (ConnectionState /
 * CapabilityStatus), identity only through the generic display projection.
 * Presentation (labels, icons, ordering, slot grouping) lives in
 * `connection-cards.ts`, not here.
 */

import type { ConnectionAccountFields } from "@rome/api-types/connected-accounts";
import { fetchJson } from "@/lib/fetch-json";
import { getActiveLocale } from "@/i18n";
import type { ComposioCliStatus } from "@/lib/provider-types";

/** Runtime health can change without a grant ceremony (for example, a long-poll
 * transport entering or leaving a cooldown), so active connection surfaces
 * refresh this feed periodically. */
export const CONNECTIONS_REFRESH_INTERVAL_MS = 30_000;

/** How soon the feed is read again while core is still checking an account
 *  with its platform (`checking`), as right after Rome's GitHub App connects:
 *  soon enough that the card goes on to GitHub's install page about as soon as
 *  GitHub answers. */
export const INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS = 500;
/** How long the sooner reads last. An account still being checked by then, as
 *  while GitHub is down, goes back to the usual 30 seconds. */
export const INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS = 30_000;

export type GrantState = "unauthorized" | "authorized" | "degraded";

/** Whether the platform accepts the connection's grant
 *  (docs/design/connections.md). */
export type ConnectionState = "working" | "broken";

export type Capability = "chat" | "act" | "watch";

export interface CapabilityDegradation {
  reason: string;
  retryAt?: string;
}

export type CapabilityStatus =
  | { state: "unlocked"; degradation?: CapabilityDegradation }
  | { state: "needs-auth"; missingGrants: string[] }
  | { state: "needs-subscription" }
  | { state: "unsupported" };

/** The generic identity view of one grant — the service's ProfileDisplay
 *  projection, normalized to nulls at the API boundary. */
export interface GrantDisplay {
  displayName: string | null;
  handle: string | null;
  email: string | null;
  avatarUrl: string | null;
}

/** Where the guardian goes to (re-)grant this connection's grants. Resolved
 *  server-side for Rome Cloud-brokered OAuth services; null for services whose
 *  connect ceremony is dashboard-local (channels). */
export interface ConnectHint {
  url: string | null;
  available: boolean;
  unavailableReason: string | null;
}

/** Rome's GitHub App (`github_app`): where to install it and pick repositories. */
export interface GithubAppInstall {
  /** GitHub's install page, or null while Rome Cloud does not name it. */
  url: string | null;
  /** How many installations the connected account reaches, or null when
   *  unknown: not connected, or GitHub did not answer. */
  installations: number | null;
  /** Each installation's account and the repositories it reaches; null when
   *  unknown. Absent from a core that predates it. */
  accounts?: GithubAppInstallAccount[] | null;
}

/** One installation of Rome's GitHub App: on which account, and which of its
 *  repositories the guardian picked. */
export interface GithubAppInstallAccount {
  login: string;
  /** Every repository of the account. */
  allRepositories: boolean;
  /** The first picked repositories' names, or null for all repositories or
   *  when GitHub did not list them. */
  repositories: string[] | null;
  /** How many repositories are picked, or null when `repositories` is. */
  repositoryCount: number | null;
  /** The account is an organization: only its owners approve new permissions.
   *  Absent, as are the two below, from a core that predates it. */
  organization?: boolean;
  /** GitHub's settings page of the installation, where new permissions are
   *  approved, or null when GitHub did not name it. */
  settingsUrl?: string | null;
  /** The permissions the app asks for that the installation has not approved
   *  yet; empty when it has them all, null when unknown. */
  newPermissions?: string[] | null;
}

export interface ApiConnection extends ConnectionAccountFields {
  /** Ledger connection id, or null for an offerable placeholder — a registered
   *  service the guardian has never connected. */
  id: string | null;
  /** The kind of connection, such as `telegram_user`. */
  connectionKind: string;
  /** The kind's name, as core gives it, such as "Discord (legacy)". */
  kindLabel: string;
  label: string;
  /** Working or broken. Null for a placeholder, and for a connection a
   *  disconnect kept with no access. */
  state: ConnectionState | null;
  /** The grant names, each a slot the dashboard can revoke. Read the
   *  connection's state from `state`, not from these. */
  grants: Record<string, GrantState>;
  display: Record<string, GrantDisplay | null>;
  capabilities: Record<Capability, CapabilityStatus>;
  connect: ConnectHint | null;
  /** How the guardian connects the kind: signing in on the platform's own
   *  page, or answering Rome's setup. */
  connectsThrough: "sign-in" | "setup";
  /** Active-setup discovery: per grant, the id of the live grant
   *  setup (if any). Lets a reopened dashboard re-attach instead of starting
   *  a fresh one. Empty when no setup is in progress. */
  setups: Record<string, string>;
  /** The chat rules the connection's kind offers on its group chats. Empty
   *  for a kind that offers none. Absent from a core that predates it. */
  chatRules?: ChatSettingField[];
  /** The values the kind's group chats run on where nobody set one. Null
   *  for a kind with no chats, and absent from a core that predates it. */
  chatRuleDefaults?: ChatSettings | null;
  /** Rome's GitHub App only. Absent for every other kind. */
  install?: GithubAppInstall;
  /** How the connection stands and the step that fixes it, as core answers
   *  it. Null for a placeholder, and for a connection a disconnect kept with
   *  no access. */
  status: ApiConnectionStatus | null;
  /** Only while core is still asking the platform how the connection stands. */
  checking?: true;
}

/** One setting on the platform that stops some or all of what a connection
 *  does. `id` names it, such as `github-app.install`, so the dashboard can
 *  word it; `text` is core's English wording. */
export interface NeededSetting {
  id: string;
  params: Record<string, string>;
  text: string;
  /** Where the guardian changes it, or null when the platform names no page. */
  url: string | null;
}

/** Why only reconnecting fixes a broken connection. */
export type BrokenReason = "access-refused" | "account-unknown";

/** Core's answer to how a connection stands (docs/design/connections.md). */
export type ApiConnectionStatus =
  | { state: "working" }
  | { state: "needs-setup"; settings: NeededSetting[] }
  | { state: "broken"; reason: BrokenReason };

/**
 * Returns how long until the connections are read again: sooner while core
 * says it is still checking an account with its platform, as right after
 * Rome's GitHub App connects, so the card does not stay green for half a
 * minute before it learns the app reaches no repository. The sooner reads
 * stop 30 seconds into a check, and start again only after the check ends.
 */
export function connectionsRefreshInterval(
  now: () => number = Date.now,
): (kinds: readonly KindEntry[] | undefined) => number {
  let checkingSince: number | null = null;
  return (kinds) => {
    const checking = kinds?.some((kind) => kind.accounts.some((account) => account.checking));
    if (!checking) {
      if (kinds) checkingSince = null;
      return CONNECTIONS_REFRESH_INTERVAL_MS;
    }
    checkingSince ??= now();
    return now() - checkingSince < INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS
      ? INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS
      : CONNECTIONS_REFRESH_INTERVAL_MS;
  };
}

/** `GET /api/connections` by kind, as core answers it; the Connections list
 *  draws one tile per kind. */
export type {
  AccountEntry as Account,
  ConnectStart as Connect,
  ConnectionStatus as Status,
  KindEntry as Kind,
  NeededSetting as Setting,
} from "@rome/api-types/connection-kinds";
import type { KindEntry } from "@rome/api-types/connection-kinds";

export interface ConnectionsView {
  kinds: KindEntry[];
  connections: ApiConnection[];
}

/**
 * Asks core to write in `language`, the language the dashboard shows. The
 * browser sends its own `Accept-Language`, which may differ from the one the
 * guardian picked in Rome, so a read whose answer carries words, such as
 * each kind's `about`, names it.
 */
export function readerLanguageHeaders(language: string = getActiveLocale()): HeadersInit {
  return { "Accept-Language": language };
}

export async function fetchConnectionsView(
  language: string = getActiveLocale(),
): Promise<ConnectionsView> {
  return fetchJson<ConnectionsView>("/api/connections", {
    headers: readerLanguageHeaders(language),
    fallback: "Failed to load connections.",
  });
}

/** The Composio account's status, with what the account lets the agent do
 *  (`about`) in `language`; null when core reports none. */
export async function fetchComposioStatus(
  language: string = getActiveLocale(),
): Promise<ComposioCliStatus | null> {
  const payload = await fetchJson<{
    composio?: ComposioCliStatus | null;
    about?: ComposioCliStatus["about"];
  }>("/api/integrations/composio/status", {
    headers: readerLanguageHeaders(language),
    fallback: "Failed to load Composio status.",
  });
  return composioStatusOf(payload);
}

/** The status the Composio status route answers, with its `about` on it. */
export function composioStatusOf(payload: {
  composio?: ComposioCliStatus | null;
  about?: ComposioCliStatus["about"];
}): ComposioCliStatus | null {
  if (!payload.composio) return null;
  return payload.about ? { ...payload.composio, about: payload.about } : payload.composio;
}

export async function fetchConnections(): Promise<ApiConnection[]> {
  return (await fetchConnectionsView()).connections;
}

/** Structured, non-throwing result from a teardown call. */
/** A disconnect that ended the connection may carry a warning: the service
 *  may still hold Rome's access, because taking it back there failed. */
export type TeardownResult = { ok: true; warning?: string } | { ok: false; error: string };

/** Disconnect an account, Rome's own or a Composio one. */
export async function disconnectAccount(accountId: string): Promise<TeardownResult> {
  return teardown(`/api/connections/${encodeURIComponent(accountId)}`);
}

/** Revoke the grant — the registry-native disconnect. The transport relocks
 *  and custody artifacts clear off the transition. The connection ends with
 *  it, whatever its kind, and a later connect makes a new one. */
export async function revokeConnectionGrant(
  connectionId: string,
  grant: string,
): Promise<TeardownResult> {
  return teardown(
    `/api/connections/${encodeURIComponent(connectionId)}/grants/${encodeURIComponent(grant)}`,
  );
}

async function teardown(url: string): Promise<TeardownResult> {
  const response = await fetch(url, { method: "DELETE" }).catch(() => null);
  if (!response) return { ok: false, error: "Failed to disconnect." };
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    return { ok: false, error: payload?.error || "Failed to disconnect." };
  }
  const payload = (await response.json().catch(() => null)) as { warning?: unknown } | null;
  return typeof payload?.warning === "string"
    ? { ok: true, warning: payload.warning }
    : { ok: true };
}
