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

/** Runtime health can change without a grant ceremony (for example, a long-poll
 * transport entering or leaving a cooldown), so active connection surfaces
 * refresh this feed periodically. */
export const CONNECTIONS_REFRESH_INTERVAL_MS = 30_000;

/** How soon the feed is read again while a working GitHub App connection's
 *  installations are unknown, as right after connecting: soon enough that the
 *  card goes on to GitHub's install page about as soon as the count arrives. */
export const INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS = 500;
/** How long the sooner reads last. A count still unknown by then, as while
 *  GitHub is down, goes back to the usual 30 seconds. */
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
 * Returns how long until the connections are read again: sooner while a
 * working GitHub App connection's installations are unknown, so its card does
 * not stay green for half a minute before it learns the app reaches no
 * repository. The sooner reads stop 30 seconds into an unknown count, and
 * start again only after GitHub has answered.
 */
export function connectionsRefreshInterval(
  now: () => number = Date.now,
): (connections: readonly ApiConnection[] | undefined) => number {
  let unknownSince: number | null = null;
  return (connections) => {
    const installationsUnknown = connections?.some(
      (connection) =>
        connection.connectionKind === "github_app" &&
        connection.state === "working" &&
        connection.install?.installations === null,
    );
    if (!installationsUnknown) {
      if (connections) unknownSince = null;
      return CONNECTIONS_REFRESH_INTERVAL_MS;
    }
    unknownSince ??= now();
    return now() - unknownSince < INSTALLATIONS_UNKNOWN_RETRY_WINDOW_MS
      ? INSTALLATIONS_UNKNOWN_REFRESH_INTERVAL_MS
      : CONNECTIONS_REFRESH_INTERVAL_MS;
  };
}

/** One kind of connection, and the accounts Rome holds of it, as core
 *  answers it. The Connections list draws one tile per kind. */
export interface Kind {
  /** Such as `telegram`, `github_app`, `composio:gmail`. */
  kind: string;
  /** Such as "Telegram", "Discord (legacy)", "Gmail". */
  name: string;
  icon: { url: string | null; darkUrl?: string };
  origin: "rome" | "composio";
  /** The status of the account that most needs the guardian; null when the
   *  kind has no account. */
  status: Status | null;
  /** How to connect a new account; null when none can be added. */
  connect: Connect | null;
  /** Other ways to the same accounts, shown under "Advanced": GitHub's
   *  whole-account way under Rome's GitHub App. */
  otherWays?: Kind[];
  accounts: Account[];
}

export interface Account {
  /** Such as `conn_…`, or `composio:gmail`. */
  id: string;
  name: string | null;
  /** Such as "@rome_guardian_bot", or an email. */
  handle: string | null;
  status: Status;
  /** How to give access again; only on a broken account. */
  reconnect?: Connect;
}

/** One thing the guardian sets up for an account to work, such as
 *  installing Rome's GitHub App on a repository. */
export interface Setting {
  id: string;
  params: Record<string, string>;
  text: string;
  url: string | null;
}

export type Status =
  | { state: "working" }
  | { state: "needs-setup"; settings: Setting[] }
  | { state: "broken"; reason: "access-refused" | "account-unknown" };

/** `start` is the URL to POST to start connecting; `unavailable` says why
 *  this host cannot. */
export type Connect = { start: string } | { unavailable: string };

export interface ConnectionsView {
  kinds: Kind[];
  connections: ApiConnection[];
}

export async function fetchConnectionsView(): Promise<ConnectionsView> {
  return fetchJson<ConnectionsView>("/api/connections", {
    fallback: "Failed to load connections.",
  });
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
  const response = await fetch(url, { method: "DELETE" });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    return { ok: false, error: payload?.error || "Failed to disconnect." };
  }
  const payload = (await response.json().catch(() => null)) as { warning?: unknown } | null;
  return typeof payload?.warning === "string"
    ? { ok: true, warning: payload.warning }
    : { ok: true };
}
