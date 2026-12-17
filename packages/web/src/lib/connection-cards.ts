/**
 * Presentation adapter for the unified Connections surface.
 *
 * `GET /api/connections` answers both what the list draws and what a detail
 * shows. `kinds` says each kind of connection, its accounts and their status,
 * and the list draws one tile per kind as core gives it. The detail of an
 * account still reads its connection from `connections` (its grants, setups,
 * agent, chat rules, GitHub installations), which this module turns into a
 * `ConnectionCard` for the ceremony components. All it adds is presentation:
 * display order, and which ceremony draws a kind.
 */

import type { AccountLink } from "@rome/api-types/account-agents";
import type { AccountValue } from "@rome/api-types/connected-accounts";
import type {
  Account,
  ApiConnection,
  ApiConnectionStatus,
  ConnectHint,
  ConnectionState,
  GithubAppInstall,
  GrantDisplay,
  Kind,
} from "@/lib/connections-api";
import type { ComposioCliStatus } from "@/lib/provider-types";
import { KIND_EXCLUDES } from "@rome/api-types/connection-kind-entries";
import type { ChatSettingField } from "@rome/api-types/chat-settings";
import type { KindAbout } from "@rome/api-types/connection-kinds";

/** The copy key a slot renders under (`connections.cards.<service>.<key>`). */
export type SlotKey = "bot" | "user";

/** One independently-connectable credential on a card, in registry vocabulary. */
export interface ConnectionSlot {
  key: SlotKey;
  /** Ledger connection id backing this slot; null until the service's connect
   *  ceremony mints the row (offerable placeholder). */
  connectionId: string | null;
  /** The registry grant name this slot revokes (`DELETE
   *  /api/connections/:id/grants/:grant`); null for zero-grant services. */
  grant: string | null;
  /** The backing connection's state: null while it gives Rome no access. */
  state: ConnectionState | null;
  /** How the backing connection stands, as core answers it. */
  status: ApiConnectionStatus | null;
  display: GrantDisplay | null;
  /** Folded display identity (displayName, else handle, else email). */
  identity: string | null;
  /** The id of the live setup for this grant, if one is
   *  in progress; the connect card re-attaches to it on reopen. Null otherwise. */
  activeSetupCid: string | null;
  /** The kind of link an agent has to this slot's account, or null when its
   *  kind of connection takes none. */
  link: AccountLink | null;
  /** The account the backing connection reaches, as core names it. */
  account?: AccountValue | null;
  /** The chat rules this slot's kind offers on its group chats. Empty or
   *  absent where it offers none, and the slot then shows no chat rules. */
  chatRules?: ChatSettingField[];
  /** What the slot lets the agent do, as core writes it: its account's
   *  `about`, else its kind's. Absent where core says nothing of it. */
  about?: KindAbout;
}

export interface ConnectionCard {
  /** The kind's name, as core gives it. */
  kindLabel: string;
  /** The route its detail opens at (`/settings/connections/:route`). */
  route: string;
  /** Service name — the brand key, copy key, and ceremony dispatch. */
  service: string;
  label: string;
  kind: "channel" | "oauth" | "composio";
  slots: ConnectionSlot[];
  connect: ConnectHint | null;
  /** Canonical id of the account's agent, or null when it has none and Rome
   *  does not listen to it. */
  agent: string | null;
  /** Whether the server reports links, so the link route exists. A core that
   *  serves accounts before agent links omits `agent`, and the picker
   *  stays hidden. */
  linkReported: boolean;
  /** The kind of link the account's agent has, or null when its kind of
   *  connection takes none. */
  link: AccountLink | null;
  /** Rome's GitHub App only: where to install it, and how many installations
   *  the connection reaches. */
  install?: GithubAppInstall;
  /** Another way to the same account, under "Advanced": the kind's
   *  `otherWays`, such as Rome's OAuth app under Rome's GitHub App. */
  advanced?: ConnectionCard[];
}

/** Whether a kind's detail lists its accounts, each with its own fix and
 *  Disconnect, rather than showing the one account's own detail. */
export function listsAccounts(kind: Kind): boolean {
  return kind.origin === "composio" || kind.accounts.length > 1;
}

/** What a route opens: a kind, or one account of a kind that lists several. */
export interface ConnectionView {
  kind: Kind;
  account: Account | null;
}

/**
 * The view `route` names: a kind, an account by its id, or an older route
 * (a channel id, or a kind shown under another as one of its other ways),
 * which opens the kind that holds it. Null when nothing matches.
 */
export function resolveRoute(
  kinds: readonly Kind[],
  connections: readonly ApiConnection[],
  route: string,
): ConnectionView | null {
  const own = kinds.find((kind) => kind.kind === route);
  if (own) return { kind: own, account: null };
  const holding = kinds.find((kind) => (kind.otherWays ?? []).some((way) => way.kind === route));
  if (holding) return { kind: holding, account: null };
  // A kind left out because its other way is connected, as GitHub for the
  // whole account beside Rome's GitHub App.
  const instead = kinds.find((kind) => (KIND_EXCLUDES[route] ?? []).includes(kind.kind));
  if (instead) return { kind: instead, account: null };
  const connection = connections.find((entry) => entry.channel === route);
  const id = connection?.id ?? route;
  for (const kind of kinds) {
    const account = kind.accounts.find((entry) => entry.id === id);
    if (account) return { kind, account: listsAccounts(kind) ? account : null };
    if ((kind.otherWays ?? []).some((way) => way.accounts.some((entry) => entry.id === id))) {
      return { kind, account: null };
    }
  }
  return null;
}

/** The route a view opens at. */
export function viewRoute(view: ConnectionView): string {
  return view.account ? view.account.id : view.kind.kind;
}

function foldIdentity(display: GrantDisplay | null): string | null {
  return display?.displayName || display?.handle || display?.email || null;
}

export function connectionIdentitySubtitle(
  display: GrantDisplay | null,
  title: string | null,
): string | undefined {
  return [display?.email, display?.handle].find(
    (value): value is string => !!value && value !== title,
  );
}

/** The copy key a kind's slot renders under: a sign-in reaches the
 *  guardian's own account, a setup reaches a bot. */
export function slotKeyOf(connectsThrough: ApiConnection["connectsThrough"]): SlotKey {
  return connectsThrough === "sign-in" ? "user" : "bot";
}

function toSlots(connection: ApiConnection, about?: KindAbout): ConnectionSlot[] {
  return Object.keys(connection.grants).map((grant) => {
    const display = connection.display[grant] ?? null;
    return {
      key: slotKeyOf(connection.connectsThrough),
      connectionId: connection.id,
      grant,
      state: connection.state,
      status: connection.status,
      display,
      identity: foldIdentity(display),
      activeSetupCid: connection.setups[grant] ?? null,
      link: connection.link ?? null,
      account: connection.account ?? null,
      ...(connection.chatRules ? { chatRules: connection.chatRules } : {}),
      ...(about ? { about } : {}),
    };
  });
}

/** One connection as a card: an account, or a kind's placeholder. `about` is
 *  what core says it lets the agent do. */
export function accountCard(
  connection: ApiConnection,
  route: string,
  about?: KindAbout,
): ConnectionCard {
  return {
    route,
    service: connection.connectionKind,
    kindLabel: connection.kindLabel,
    label: connection.kindLabel,
    kind: connection.connectsThrough === "sign-in" ? "oauth" : "channel",
    slots: toSlots(connection, about),
    connect: connection.connect,
    agent: connection.agent ?? null,
    linkReported: connection.agent !== undefined,
    link: connection.link ?? null,
    ...(connection.install ? { install: connection.install } : {}),
  };
}

/** The connection a kind of at most one account shows: its account's, else
 *  the placeholder core lists for a kind with none. */
function kindConnection(
  kind: Kind,
  connections: readonly ApiConnection[],
): ApiConnection | undefined {
  const account = kind.accounts[0];
  if (account) return connections.find((entry) => entry.id === account.id);
  return (
    connections.find((entry) => entry.connectionKind === kind.kind && entry.id === null) ??
    connections.find((entry) => entry.connectionKind === kind.kind)
  );
}

/** The card a kind of at most one account shows its detail with, its other
 *  ways under Advanced. Null when `connections` does not hold it. */
export function kindCard(kind: Kind, connections: readonly ApiConnection[]): ConnectionCard | null {
  const connection = kindConnection(kind, connections);
  if (!connection) return null;
  const about = kind.accounts[0]?.about ?? kind.about;
  const card = { ...accountCard(connection, kind.kind, about), label: kind.name };
  const advanced = (kind.otherWays ?? []).flatMap((way) => {
    const other = kindCard(way, connections);
    return other ? [other] : [];
  });
  return advanced.length > 0 ? { ...card, advanced } : card;
}

/** The card one account of a kind that lists several shows its detail with. */
export function listedAccountCard(
  view: ConnectionView & { account: Account },
  connections: readonly ApiConnection[],
): ConnectionCard | null {
  const connection = connections.find((entry) => entry.id === view.account.id);
  if (!connection) return null;
  const line = view.account.name ?? view.account.handle;
  return {
    ...accountCard(connection, view.account.id, view.account.about ?? view.kind.about),
    label: line ? `${view.kind.name} · ${line}` : view.kind.name,
  };
}

/** The Composio ACCOUNT broker as a card. Not a registry connection — its Auth
 *  is the CLI login (`/api/integrations/composio/*`) — but its detail draws
 *  with the same ceremony frame, so synthesize its slot in the shared
 *  vocabulary. */
export function composioCard(status: ComposioCliStatus | null): ConnectionCard {
  return {
    route: "composio",
    service: "composio",
    kindLabel: "Composio",
    label: "Composio",
    kind: "composio",
    slots: [
      {
        key: "user",
        connectionId: null,
        grant: null,
        state: status?.loggedIn ? "working" : null,
        status: status?.loggedIn ? { state: "working" } : null,
        display: null,
        identity: null,
        activeSetupCid: null,
        link: null,
        ...(status?.about ? { about: status.about } : {}),
      },
    ],
    connect: null,
    agent: null,
    linkReported: false,
    link: null,
  };
}

/** A card is connected while any of its accounts gives Rome access, working or
 *  broken. */
export function isConnectedCard(card: ConnectionCard): boolean {
  return card.slots.some((slot) => slot.state !== null);
}
