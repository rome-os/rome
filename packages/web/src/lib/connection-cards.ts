/**
 * Presentation adapter for the unified Connections surface.
 *
 * `GET /api/connections` is the single data source — this module adds ONLY
 * presentation: labels, brand keys, ordering, and slot grouping. A service can
 * hold several Connections, each backing one account (channel), and each
 * account gets its own card routed by its channel name. Only the first account
 * of a service takes the folded slots below (the Telegram
 * personal account folds onto the Telegram card as its `session` slot; the
 * Composio account broker appends as a synthetic card since it is not a
 * registry connection). Connection state stays registry vocabulary
 * (`ConnectionState`) verbatim — the old client-side fold of
 * `/api/channels/status` + `/api/integrations` and its
 * `UnifiedConnection`/`CredentialSlot` vocabulary are gone.
 *
 * One presentation rule carried over from the old fold: unavailable is not
 * disconnected. An OAuth service whose connect hint reports
 * `available: false` renders as "Unavailable" with the reason, not as a plain
 * "Not connected".
 */

import type { AccountLink } from "@rome/api-types/account-agents";
import type {
  ApiConnection,
  CapabilityDegradation,
  ConnectHint,
  ConnectionState,
  GithubAppInstall,
  GrantDisplay,
} from "@/lib/connections-api";
import type { ComposioCliStatus } from "@/lib/provider-types";
import type { ChatSettingField } from "@rome/api-types/chat-settings";

/** The copy key a slot renders under (`connections.cards.<service>.<key>`). */
export type SlotKey = "bot" | "session" | "user";

export type ConnectionAccountType =
  | "bot"
  | "officialApp"
  | "personal"
  | "agentInbox"
  | "store"
  | "agent";

/** One independently-connectable credential on a card, in registry vocabulary. */
export interface ConnectionSlot {
  key: SlotKey;
  /** Ledger connection id backing this slot; null until the service's connect
   *  ceremony mints the row (offerable placeholder). */
  connectionId: string | null;
  /** The registry grant name this slot revokes (`DELETE
   *  /api/connections/:id/grants/:grant`); null for zero-grant services. */
  grant: string | null;
  accountType?: ConnectionAccountType;
  /** The backing connection's state: null while it gives Rome no access. */
  state: ConnectionState | null;
  display: GrantDisplay | null;
  /** Folded display identity (displayName, else handle, else email). */
  identity: string | null;
  /** The id of the live setup for this grant, if one is
   *  in progress; the connect card re-attaches to it on reopen. Null otherwise. */
  activeSetupCid: string | null;
  /** The kind of link an agent has to this slot's account, or null when its
   *  kind of connection takes none. */
  link: AccountLink | null;
  /** The chat rules this slot's kind offers on its group chats. Empty or
   *  absent where it offers none, and the slot then shows no chat rules. */
  chatRules?: ChatSettingField[];
}

export interface ConnectionCard {
  /** The card's route id (`/settings/connections/:route`): the account's
   *  channel id when it has one, else the service. The first account of a
   *  service routes as the service (`feishu`), and later ones by their opaque
   *  channel id. */
  route: string;
  /** Service name — the brand key, copy key, and ceremony dispatch. */
  service: string;
  label: string;
  kind: "channel" | "oauth" | "composio";
  /** Transient runtime impairment. The underlying grant can remain authorized
   *  and recover automatically while this warning is present. */
  degradation: CapabilityDegradation | null;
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
  /** Whether the service offers "add another account". */
  severalAccounts: boolean;
  /** Rome holds access, but its channel does not know which account it is,
   *  so it hears and sends nothing. */
  accountUnknown?: boolean;
  /** Rome's GitHub App only: where to install it, and how many installations
   *  the connection reaches. */
  install?: GithubAppInstall;
  /** The one GitHub card only: which of GitHub's two connections it shows,
   *  Rome's GitHub App (`app`) or Rome's OAuth app (`oauth`). */
  githubMethod?: "app" | "oauth";
  /** Another way in, folded under the card's own connection: Rome's OAuth
   *  app on the one GitHub card while neither is connected, or the
   *  guardian's own Discord bots on the one Discord card. */
  advanced?: ConnectionCard[];
}

/** Fixed dashboard ordering: Talk channels, then OAuth services; services
 *  the registry reports that we have no order for follow alphabetically, and
 *  the Composio broker card always closes the list. */
const SERVICE_ORDER = [
  "telegram",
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

const LABELS: Record<string, string> = {
  telegram: "Telegram",
  whatsapp: "WhatsApp",
  linkedin: "LinkedIn",
  discord: "Discord bot",
  discord_app: "Discord",
  email: "Email",
  feishu: "Feishu",
  lark: "Lark",
  agents: "Agents",
  webchat: "Webchat",
  github: "GitHub",
  github_app: "GitHub (by repository)",
  google: "Google",
  microsoft: "Microsoft",
  slack: "Slack",
  slack_app: "Slack",
  shopify: "Shopify",
  composio: "Composio",
};

const OAUTH_SERVICES = new Set(["github", "github_app", "google", "microsoft", "shopify"]);

interface GrantPresentation {
  /** The copy slot key this grant renders under when not folded onto another
   *  card's slot (e.g. `telegram_user` folds onto `telegram` as `session`). */
  slot?: SlotKey;
  accountType: ConnectionAccountType;
}

/** Per-grant presentation metadata: copy slot key and connected-account badge
 *  type. A channel's single Talk grant is the generic `bot` slot whatever the
 *  grant is named; an OAuth grant is the `user` slot. Folded personal-account
 *  kinds like `telegram_user` omit `slot` because `buildConnectionCards`
 *  assigns their `session` slot explicitly. */
const GRANT_PRESENTATION: Record<string, Record<string, GrantPresentation>> = {
  telegram: { bot: { slot: "bot", accountType: "bot" } },
  telegram_user: { session: { accountType: "personal" } },
  whatsapp: { session: { slot: "bot", accountType: "personal" } },
  linkedin: { session: { slot: "bot", accountType: "personal" } },
  discord: { bot: { slot: "bot", accountType: "bot" } },
  discord_app: { bot: { slot: "bot", accountType: "officialApp" } },
  email: { inbox: { slot: "bot", accountType: "agentInbox" } },
  feishu: { app: { slot: "bot", accountType: "bot" } },
  slack_app: { bot: { slot: "bot", accountType: "officialApp" } },
  agents: { cloud: { slot: "bot", accountType: "agent" } },
  github: { user: { slot: "user", accountType: "personal" } },
  github_app: { user: { slot: "user", accountType: "personal" } },
  google: { user: { slot: "user", accountType: "personal" } },
  microsoft: { user: { slot: "user", accountType: "personal" } },
  shopify: { store: { slot: "user", accountType: "store" } },
};

export function connectionAccountType(
  connectionKind: string,
  grant: string | null,
): ConnectionAccountType | undefined {
  return grant ? GRANT_PRESENTATION[connectionKind]?.[grant]?.accountType : undefined;
}

function slotKeyFor(service: string, grant: string): SlotKey {
  const mapped = GRANT_PRESENTATION[service]?.[grant]?.slot;
  if (mapped) return mapped;
  return OAUTH_SERVICES.has(service) ? "user" : "bot";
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

function toSlots(connection: ApiConnection, key?: SlotKey): ConnectionSlot[] {
  return Object.keys(connection.grants).map((grant) => {
    const display = connection.display[grant] ?? null;
    return {
      key: key ?? slotKeyFor(connection.connectionKind, grant),
      connectionId: connection.id,
      grant,
      accountType: connectionAccountType(connection.connectionKind, grant),
      state: connection.state,
      display,
      identity: foldIdentity(display),
      activeSetupCid: connection.setups[grant] ?? null,
      link: connection.link ?? null,
      ...(connection.chatRules ? { chatRules: connection.chatRules } : {}),
    };
  });
}

/**
 * Human-readable name for a service id. Exported because brand badges are
 * `aria-hidden`, so surfaces that show a provider only as an icon still need
 * its name in accessible text.
 */
export function serviceLabel(service: string): string {
  return LABELS[service] ?? service.charAt(0).toUpperCase() + service.slice(1);
}

function runtimeDegradation(connection: ApiConnection): CapabilityDegradation | null {
  for (const status of Object.values(connection.capabilities)) {
    if (status.state === "unlocked" && status.degradation) return status.degradation;
  }
  return null;
}

/** The card route an account opens at: its channel id, else its service for a
 *  placeholder or a core that predates accounts. */
export function connectionRoute(connection: ApiConnection): string {
  return connection.channel || connection.connectionKind;
}

/** The route of the card whose slots `connectionId` backs, or null when no
 *  card lists it. */
export function accountRoute(cards: ConnectionCard[], connectionId: string): string | null {
  return (
    cards.find((card) =>
      cardAccounts(card).some((account) =>
        account.slots.some((slot) => slot.connectionId === connectionId),
      ),
    )?.route ?? null
  );
}

function toCard(connection: ApiConnection): ConnectionCard {
  const slots = toSlots(connection);
  return {
    route: connectionRoute(connection),
    service: connection.connectionKind,
    // Several accounts of one service are told apart by name once the whole
    // list is known (`labelAccounts`).
    label: serviceLabel(connection.connectionKind),
    kind: OAUTH_SERVICES.has(connection.connectionKind) ? "oauth" : "channel",
    degradation: runtimeDegradation(connection),
    slots,
    connect: connection.connect,
    // The bot's link only. A folded personal account (`telegram_user`) keeps
    // its own link, which this card does not show or set yet.
    agent: connection.agent ?? null,
    linkReported: connection.agent !== undefined,
    link: connection.link ?? null,
    severalAccounts: connection.severalAccounts === true,
    ...(accountUnknown(connection) ? { accountUnknown: true } : {}),
    ...(connection.install ? { install: connection.install } : {}),
  };
}

/** A working connection whose channel does not know its account hears and
 *  sends nothing. */
function accountUnknown(connection: ApiConnection): boolean {
  return connection.accountUnknown === true && connection.state === "working";
}

/** The Composio ACCOUNT broker as a card. Not a registry connection — its Auth
 *  is the CLI login (`/api/integrations/composio/*`) — but it renders in the
 *  same list, so synthesize its slot in the shared vocabulary. Only appears
 *  once the CLI is installed on the host. */
function composioCard(status: ComposioCliStatus): ConnectionCard {
  return {
    route: "composio",
    service: "composio",
    label: serviceLabel("composio"),
    kind: "composio",
    degradation: null,
    slots: [
      {
        key: "user",
        connectionId: null,
        grant: null,
        state: status.loggedIn ? "working" : null,
        display: null,
        identity: null,
        activeSetupCid: null,
        link: null,
      },
    ],
    connect: null,
    agent: null,
    linkReported: false,
    link: null,
    severalAccounts: false,
  };
}

/** Personal-account services that present as a `session` slot on their brand's
 *  card rather than a card of their own. One brand, two credentials: Telegram's
 *  bot and the guardian's own account. */
const FOLDED_ACCOUNT_SERVICES: Record<string, string> = {
  telegram_user: "telegram",
};

export function buildConnectionCards(
  connections: ApiConnection[],
  composio?: ComposioCliStatus | null,
): ConnectionCard[] {
  const cards = new Map<string, ConnectionCard>();
  const folded = new Map<string, ApiConnection>();

  for (const connection of connections) {
    if (FOLDED_ACCOUNT_SERVICES[connection.connectionKind]) {
      folded.set(connection.connectionKind, connection);
      continue;
    }
    // One card per account, keyed by its route. Two connections claiming one
    // route would be an upstream invariant break — keep the first and let the
    // detail surface expose the anomaly.
    const card = toCard(connection);
    if (!cards.has(card.route)) {
      cards.set(card.route, card);
    }
  }

  // A personal account is its own registry service but presents as the
  // `session` slot of its brand's card. The brand card may be absent — a
  // service can be registered without the bot half ever being connected — so
  // the fold creates it rather than dropping the account. The fold lands on
  // the brand's first account: the one whose route is the brand itself, or
  // else the first listed, since a bot that is not the brand's first
  // connected one has a route of its own.
  for (const [service, connection] of folded) {
    const brand = FOLDED_ACCOUNT_SERVICES[service]!;
    const sessionSlots = toSlots(connection, "session");
    const card =
      cards.get(brand) ?? [...cards.values()].find((candidate) => candidate.service === brand);
    if (card) {
      card.slots.push(...sessionSlots);
      card.degradation ??= runtimeDegradation(connection);
      if (accountUnknown(connection)) card.accountUnknown = true;
    } else {
      cards.set(brand, {
        route: brand,
        service: brand,
        label: serviceLabel(brand),
        kind: "channel",
        degradation: runtimeDegradation(connection),
        slots: sessionSlots,
        connect: null,
        agent: null,
        linkReported: false,
        link: null,
        severalAccounts: false,
        ...(accountUnknown(connection) ? { accountUnknown: true } : {}),
      });
    }
  }

  foldGithub(cards);
  foldDiscord(cards);

  if (composio?.installed) {
    cards.set("composio", composioCard(composio));
  }

  const sorted = [...cards.values()].sort((a, b) => {
    if ((a.kind === "composio") !== (b.kind === "composio")) return a.kind === "composio" ? 1 : -1;
    const ai = SERVICE_ORDER.indexOf(a.service);
    const bi = SERVICE_ORDER.indexOf(b.service);
    if (ai !== -1 || bi !== -1) {
      const byService =
        (ai === -1 ? SERVICE_ORDER.length : ai) - (bi === -1 ? SERVICE_ORDER.length : bi);
      if (byService !== 0) return byService;
    } else if (a.service !== b.service) {
      return a.service.localeCompare(b.service);
    }
    return compareAccounts(a, b);
  });
  labelAccounts(sorted);
  return sorted;
}

/**
 * GitHub's two connections show as one "GitHub" card, routed as `github`, once
 * Rome's GitHub App (`github_app`) is listed. The app leads, with Rome's OAuth
 * app (`github`) under "Advanced". Only one of the two can be connected, so a
 * connected one is the card and Advanced is gone: a guardian connected through
 * the OAuth app keeps the card they had.
 */
function foldGithub(cards: Map<string, ConnectionCard>): void {
  const app = cards.get("github_app");
  const oauth = cards.get("github");
  if (!app || !oauth) return;
  cards.delete("github_app");
  if (isConnectedCard(oauth)) {
    cards.set("github", { ...oauth, githubMethod: "oauth" });
    return;
  }
  cards.set("github", {
    ...app,
    route: "github",
    label: serviceLabel("github"),
    githubMethod: "app",
    ...(isConnectedCard(app) ? {} : { advanced: [oauth] }),
  });
}

/**
 * Discord shows as one "Discord" card: Rome's own bot (`discord_app`) leads,
 * and the guardian's own bots (`discord`, one card per bot) go under it, in
 * "Connect your own Discord bot". Both can be connected at once, so the own
 * bots stay there whatever is connected.
 */
function foldDiscord(cards: Map<string, ConnectionCard>): void {
  const all = [...cards.values()];
  const app = all.find((card) => card.service === "discord_app");
  const bots = all.filter((card) => card.service === "discord").sort(compareAccounts);
  if (!app || bots.length === 0) return;
  for (const bot of bots) cards.delete(bot.route);
  labelAccounts(bots);
  cards.set(app.route, { ...app, advanced: bots });
}

/** The card's own accounts, then those folded under it. */
export function cardAccounts(card: ConnectionCard): ConnectionCard[] {
  return [card, ...(card.advanced ?? [])];
}

/** The route a card opens at for `route`: `github_app`'s own route, where
 *  connecting it returns, opens the one GitHub card. */
export function cardRoute(cards: ConnectionCard[], route: string): string {
  if (cards.some((card) => card.route === route)) return route;
  if (route === "github_app") return "github";
  // An own Discord bot's route opens the one Discord card that holds it.
  return cards.find((card) => card.advanced?.some((bot) => bot.route === route))?.route ?? route;
}

/** Within one service the first account leads. Later accounts keep the order
 *  the server lists them in, since their channel ids are opaque. */
function compareAccounts(a: ConnectionCard, b: ConnectionCard): number {
  if ((a.route === a.service) !== (b.route === b.service)) return a.route === a.service ? -1 : 1;
  return 0;
}

/** When a service has several accounts, labels each one "Feishu · <bot name>"
 *  so the cards tell them apart. An account without a name yet (one whose
 *  setup has not run) keeps the plain service label, and a channel id never
 *  reaches a label. A service with one account keeps the plain label. */
function labelAccounts(cards: ConnectionCard[]): void {
  const perService = new Map<string, number>();
  for (const card of cards) perService.set(card.service, (perService.get(card.service) ?? 0) + 1);
  for (const card of cards) {
    if ((perService.get(card.service) ?? 0) < 2) continue;
    const identity = card.slots.find((slot) => slot.key !== "session")?.identity;
    if (identity) card.label = `${serviceLabel(card.service)} · ${identity}`;
  }
}

/** A card is connected while any of its accounts gives Rome access, working or
 *  broken. A broken one stays connected so it is fixed where it is listed,
 *  instead of reading as something new to add. */
export function isConnectedCard(card: ConnectionCard): boolean {
  return cardAccounts(card).some((account) => account.slots.some((slot) => slot.state !== null));
}
