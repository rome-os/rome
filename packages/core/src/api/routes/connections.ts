// Connection management HTTP surface. Vocabulary: docs/design/connections.md.
//
// One list for everything the ConnectionRegistry holds — channels and OAuth
// integrations alike — the sole feed for the dashboard's Connections surface.
// Registered connection kinds with no connection row yet appear as offerable
// placeholders (`id: null`) so a fresh install still renders the full catalog.
// The projection speaks registry vocabulary (ConnectionState / CapabilityStatus)
// verbatim; identity only ever crosses through the descriptor's `reviveProfile`
// hook, so no kind-specific profile field name is known here. Minting stays in
// the connect setup, a later account of a connection kind included.

import type { AccountValue, ConnectionAccountFields } from "@rome/api-types/connected-accounts";
import { kindEntries } from "./connection-kinds.js";
import { withAbout } from "@rome/api-types/connection-about";
import { KIND_EXCLUDES } from "@rome/api-types/connection-kind-entries";
import { readerLanguage } from "../reader-language.js";
import { sourceOwning } from "../connection-source.js";
import { Hono } from "hono";
import { isSameOriginMutationRequest } from "../../lib/mutation-origin.js";
import {
  isEnabledOAuthProvider,
  isOAuthProvider,
} from "../../connections/oauth/oauth-providers.js";
import {
  createRomeCloudOAuthStartUrl,
  romeCloudUnavailableReason,
} from "../../connections/oauth/rome-cloud-oauth.js";
import {
  type ConnectionRegistry,
  type GrantValue,
  reachedAccount,
  disconnectConnection,
  type SetupManager,
} from "../../connections/index.js";
import {
  type GithubAppInstall,
  githubAppSettings,
  withGithubAppInstall,
} from "../../connections/github-app/install.js";
import { addressOf } from "../../connections/access.js";
import { lacksPermission } from "../../connections/held-connections.js";
import type { NotionPages } from "../../connections/notion/pages.js";
import {
  connectionStatus,
  type ConnectionStatus,
  type NeededSetting,
} from "../../connections/status.js";
import type { ChatLink, Community, KindAbout } from "@rome/api-types/connection-kinds";
import type {
  Capability,
  CapabilityStatus,
  Connection,
  ConnectionDescriptor,
  ConnectionState,
  GrantName,
  GrantState,
} from "../../connections/types.js";
import { ChannelRecordsRepository } from "../../db/repositories/channel-records.js";
import { agentOfKindIn } from "../../concierge/on-connection.js";
import { accountLinkOf } from "../../chats/connected-accounts/account-links.js";
import { remoteMcpOffered, kindOffered } from "../kinds-on-trial.js";
import type { ApiDeps } from "../deps.js";
import { requestRomeCloudAccount } from "./setups.js";
import { requireConnectionRegistry } from "../helpers.js";
import type { ChatSettingField, ChatSettings } from "@rome-os/app-runtime";
import {
  UNDECLARED_CHAT_RULES,
  asChatSettings,
  effectiveChatRules,
  offeredChatRules,
} from "../../chat-settings/rules.js";

/** What a connection lets Rome do, by capability. A connection watches
 *  nothing itself: the Concierge's list overlays what a provider watches. */
export type WireCapabilities = Record<Capability | "watch", CapabilityStatus>;

const wireCapabilities = (status: Record<Capability, CapabilityStatus>): WireCapabilities => ({
  ...status,
  watch: { state: "unsupported" },
});

/** The live setup that a listing shows for `(idOrKind, grant)`, or null. */
type SetupLookup = (idOrKind: string, grant: string) => string | null;

/** The setups a listing shows: only those that the person asking started. */
function setupsStartedBy(manager: SetupManager | null, person: string | undefined): SetupLookup {
  return (idOrKind, grant) => manager?.activeStartedBy(idOrKind, grant, person) ?? null;
}

/** Per-grant active-setup ids for a connection.
 *  `idOrKind` is the connection id for a real connection, or the connection kind
 *  for an offerable placeholder (the same key the setup route addresses).
 *  Empty when no setup that the listing shows is live. */
function activeSetups(
  setupOf: SetupLookup,
  idOrKind: string,
  grantNames: string[],
): Record<GrantName, string> {
  const out: Record<GrantName, string> = {};
  for (const name of grantNames) {
    const cid = setupOf(idOrKind, name);
    if (cid) out[name] = cid;
  }
  return out;
}

/** The generic identity view of one grant — reviveProfile's ProfileDisplay
 *  normalized to nulls at the boundary. */
interface GrantDisplayView {
  displayName: string | null;
  handle: string | null;
  email: string | null;
  avatarUrl: string | null;
}

/** Where the guardian goes to (re-)grant this connection's grants. Resolved
 *  server-side for Rome Cloud-brokered OAuth connection kinds; null for connection kinds whose
 *  connect setup is dashboard-local (channels). */
export interface ConnectHint {
  url: string | null;
  available: boolean;
  unavailableReason: string | null;
}

/** How a kind is connected: a sign-in on the platform, or Rome's setup.
 *  Clients pick the layout from this, never from whether `connect` is null:
 *  a setup kind gets a `connect` too where this Rome cannot connect it. */
export type ConnectsThrough = "sign-in" | "setup";

const connectsThrough = (connectionKind: string): ConnectsThrough =>
  isOAuthProvider(connectionKind) ? "sign-in" : "setup";

export interface ConnectionView
  extends Required<
      Pick<ConnectionAccountFields, "channel" | "platform" | "account" | "link" | "severalAccounts">
    >,
    Pick<ConnectionAccountFields, "agent" | "accountUnknown"> {
  /** Ledger connection id, or null for an offerable placeholder — a registered
   *  connection kind the guardian has never connected (nothing to address or tear down
   *  yet; the connect setup mints the row). */
  id: string | null;
  /** The kind of connection, such as `telegram_user`. */
  connectionKind: string;
  label: string;
  /** The kind's display name ("GitHub"), where `label` is the kind id until
   *  someone renames the connection. */
  kindLabel: string;
  /** The host of a service the guardian added by its address, where the next
   *  account signs in. */
  host?: string;
  /** The host this account of it is at. */
  accountHost?: string;
  /** What that service lets the agent do. */
  about?: KindAbout;
  /** Working or broken. Null for a placeholder, and for a connection a
   *  disconnect kept with no access. */
  state: ConnectionState | null;
  /** @deprecated Per-grant states, which apps built before `state` read. */
  grants: Record<GrantName, GrantState>;
  /** One entry per declared grant: the revived display, or null when the grant
   *  has no stored profile or the descriptor exposes no projection. */
  display: Record<GrantName, GrantDisplayView | null>;
  capabilities: WireCapabilities;
  connect: ConnectHint | null;
  /** How the guardian connects the kind: signing in on the platform's own
   *  page, or answering Rome's setup. */
  connectsThrough: ConnectsThrough;
  /** Active-setup discovery: per grant, the id of the live grant
   *  setup (if any), so a reopened dashboard re-attaches to it instead of
   *  starting a fresh one. Empty when no setup is in progress. */
  setups: Record<GrantName, string>;
  /** The chat rules the connection's kind offers the guardian on its group
   *  chats, in the order the dashboard lists them. Empty for a kind that
   *  offers none, whose page then shows no chat rules. */
  chatRules: ChatSettingField[];
  /** The values the kind's group chats run on where nobody set one: its
   *  fixed values, else Core's defaults. Null for a kind with no chats. */
  chatRuleDefaults: ChatSettings | null;
  /** Rome's GitHub App (`github_app`) only: where to install it and pick
   *  repositories, and how many installations the connection reaches. */
  install?: GithubAppInstall;
  /** A working Notion connection only: the pages shared with it. Absent
   *  when Notion did not list them. */
  notionPages?: NotionPages;
  /** How the connection stands and the step that fixes it. Null for a
   *  placeholder, and for a connection a disconnect kept with no access. */
  status: ConnectionStatus | null;
  /** Only while Rome is still asking the platform how the connection
   *  stands: a working GitHub App connection whose installations GitHub has
   *  not told yet. Its status may change within seconds. */
  checking?: true;
  /** Settings Rome cannot read on the platform, for the guardian to make
   *  sure of. They never change `status`. */
  settingsToCheck?: NeededSetting[];
  /** How to open a chat with the account on its platform. */
  chatLink?: ChatLink;
  /** The communities the account is in, as its client last read them on the
   *  platform, such as the Discord servers Rome's bot is in. */
  communities?: Community[];
}

/** A connection's view before the facts read from outside Rome join it, and
 *  its status with them. */
type ConnectionViewBase = Omit<
  ConnectionView,
  "status" | "install" | "notionPages" | "checking" | "communities"
>;

/** Per-grant extras for the detail view — grant envelope fields the list
 *  doesn't carry, normalized to ISO strings (no raw DB values). */
interface GrantDetailView {
  grantedAt: string | null;
  lastRenewedAt: string | null;
  degraded: { at: string; reason: string } | null;
  tokenExpiresAt: string | null;
}

function connectHint(
  descriptor: ConnectionDescriptor | null,
  connectionKind: string,
  state: ConnectionState | null,
): ConnectHint | null {
  const unavailableReason = descriptor?.needsRomeCloud ? romeCloudUnavailableReason() : null;
  if (unavailableReason) return { url: null, available: false, unavailableReason };
  if (!isOAuthProvider(connectionKind)) return null;
  // A broken connection is repaired, not started over: the link says so. Beside an
  // account that works it adds another, and has the provider ask which one.
  const link = createRomeCloudOAuthStartUrl(connectionKind, {
    reconnect: state === "broken" || (state !== null && offersAnotherAccount(descriptor)),
  });
  return {
    url: link.connectUrl,
    available: link.available,
    unavailableReason: link.unavailableReason,
  };
}

/** One grant read per connection; both view builders below project from it. */
async function loadGrant(
  registry: ConnectionRegistry,
  conn: Connection,
): Promise<GrantValue | null> {
  return registry.grantOf(conn.id);
}

/** The account `record`'s grant reaches, as the wire names it. */
function accountView(
  descriptor: ConnectionDescriptor | null,
  record: GrantValue | null,
): AccountValue | null {
  const account = descriptor && record ? reachedAccount(descriptor, record) : undefined;
  return account ? { platform: account.platform, id: account.accountId } : null;
}

/** The chat rules a kind offers, or none for a kind that has no chats. */
function chatRulesOfKind(descriptor: ConnectionDescriptor | null): ChatSettingField[] {
  return descriptor?.capabilities.messaging ? offeredChatRules(descriptor.chatRules) : [];
}

/** What a kind's group chats run on where nobody set a value, or null for a
 *  kind that has no chats. */
function chatRuleDefaultsOfKind(descriptor: ConnectionDescriptor | null): ChatSettings | null {
  if (!descriptor?.capabilities.messaging) return null;
  return asChatSettings(effectiveChatRules(descriptor.chatRules ?? UNDECLARED_CHAT_RULES, {}));
}

function buildConnectionView(
  registry: ConnectionRegistry,
  conn: Connection,
  record: GrantValue | null,
  setupOf: SetupLookup,
  channel: { id: string; platformAccountId: string | null } | null,
  agent: string | null,
): ConnectionViewBase {
  const revive = registry.getDescriptor(conn.connectionKind)?.reviveProfile;
  const link = registry.getDescriptor(conn.connectionKind)?.link ?? null;
  const account = accountView(registry.getDescriptor(conn.connectionKind), record);
  const grants = conn.auth.grants();
  const descriptor = registry.getDescriptor(conn.connectionKind);
  const settingsToCheck =
    record?.profile && descriptor?.settingsToCheck
      ? descriptor.settingsToCheck(record.profile)
      : [];
  const chatLink =
    record?.profile && descriptor?.chatLinkOf ? descriptor.chatLinkOf(record.profile) : null;

  const display: Record<GrantName, GrantDisplayView | null> = {};
  for (const name of Object.keys(grants)) {
    const profile = record?.profile;
    const revived = profile && revive ? revive(profile) : undefined;
    display[name] = revived
      ? {
          displayName: revived.displayName ?? null,
          handle: revived.handle ?? null,
          email: revived.email ?? null,
          avatarUrl: revived.avatarUrl ?? null,
        }
      : null;
  }

  return {
    id: conn.id,
    connectionKind: conn.connectionKind,
    label: conn.label,
    kindLabel: registry.getDescriptor(conn.connectionKind)?.label ?? conn.connectionKind,
    ...(descriptor?.added && descriptor.adapter
      ? {
          host: descriptor.added.host,
          accountHost: new URL(addressOf(descriptor, conn.profile)).host,
          about: { lines: [...descriptor.added.lets] },
        }
      : {}),
    state: conn.state(),
    grants,
    display,
    capabilities: wireCapabilities(conn.status()),
    connect: connectHint(
      registry.getDescriptor(conn.connectionKind) ?? null,
      conn.connectionKind,
      conn.state(),
    ),
    connectsThrough: connectsThrough(conn.connectionKind),
    setups: activeSetups(setupOf, conn.id, Object.keys(grants)),
    channel: channel?.id ?? null,
    platform: account?.platform ?? null,
    account,
    ...(channel ? { accountUnknown: channel.platformAccountId === null } : {}),
    // Null means silent, so a connection kind that takes no link reports none.
    agent: link === null ? undefined : agent,
    link,
    severalAccounts: offersAnotherAccount(registry.getDescriptor(conn.connectionKind)),
    chatRules: chatRulesOfKind(registry.getDescriptor(conn.connectionKind)),
    chatRuleDefaults: chatRuleDefaultsOfKind(registry.getDescriptor(conn.connectionKind)),
    ...(settingsToCheck.length > 0 ? { settingsToCheck } : {}),
    ...(chatLink ? { chatLink } : {}),
  };
}

function buildGrantDetails(
  conn: Connection,
  rec: GrantValue | null,
): Record<GrantName, GrantDetailView> {
  const details: Record<GrantName, GrantDetailView> = {};
  for (const name of Object.keys(conn.auth.grants())) {
    const expiresAt = rec?.credential?.expiresAt;
    details[name] = {
      grantedAt: rec?.grantedAt?.toISOString() ?? null,
      lastRenewedAt: rec?.lastRenewedAt?.toISOString() ?? null,
      degraded: rec?.degraded
        ? { at: rec.degraded.at.toISOString(), reason: rec.degraded.reason }
        : null,
      tokenExpiresAt: expiresAt && expiresAt !== "never" ? expiresAt.toISOString() : null,
    };
  }
  return details;
}

async function serializeConnection(
  registry: ConnectionRegistry,
  conn: Connection,
  setupOf: SetupLookup,
  channels: ChannelRecordsRepository,
): Promise<ConnectionViewBase> {
  return buildConnectionView(
    registry,
    conn,
    await loadGrant(registry, conn),
    setupOf,
    channels.byConnection(conn.id) ?? null,
    agentOfKindIn(registry)(conn.connectionKind),
  );
}

/** Whether the guardian can add another account of a kind: never for a
 *  deprecated one, which connects no new account. */
function offersAnotherAccount(descriptor: ConnectionDescriptor | null | undefined): boolean {
  return descriptor?.severalAccounts === true && descriptor.deprecated !== true;
}

/** An offerable placeholder: a registered connection kind with no connection row yet.
 *  Mirrors exactly what a freshly minted connection would project — its grant
 *  unauthorized, every declared capability needs-auth — without writing a row:
 *  minting stays in the connect setup. */
function placeholderView(
  connectionKind: string,
  descriptor: ConnectionDescriptor,
  setupOf: SetupLookup,
): ConnectionViewBase {
  const grants: Record<GrantName, GrantState> = { [descriptor.grant]: "unauthorized" };
  const display: Record<GrantName, GrantDisplayView | null> = { [descriptor.grant]: null };

  const capStatus = (kind: "messaging" | "actor"): CapabilityStatus => {
    const cap =
      descriptor.capabilities[kind] ?? (kind === "actor" ? descriptor.adapter : undefined);
    if (!cap) return { state: "unsupported" };
    return { state: "needs-auth", missingGrants: [descriptor.grant] };
  };

  return {
    id: null,
    connectionKind,
    label: connectionKind,
    kindLabel: descriptor.label ?? connectionKind,
    state: null,
    grants,
    display,
    capabilities: wireCapabilities({
      chat: capStatus("messaging"),
      act: capStatus("actor"),
    }),
    connect: connectHint(descriptor, connectionKind, null),
    connectsThrough: connectsThrough(connectionKind),
    setups: activeSetups(setupOf, connectionKind, [descriptor.grant]),
    channel: null,
    platform: null,
    account: null,
    link: descriptor.link ?? null,
    severalAccounts: offersAnotherAccount(descriptor),
    chatRules: chatRulesOfKind(descriptor),
    chatRuleDefaults: chatRuleDefaultsOfKind(descriptor),
  };
}

/** Whether this Rome offers a kind for a new account: not deprecated, not
 *  one the person added by its address, and not a provider turned off here. */
function offersKind(registry: ConnectionRegistry, connectionKind: string): boolean {
  const descriptor = registry.getDescriptor(connectionKind);
  if (descriptor?.deprecated || descriptor?.added) return false;
  return !isOAuthProvider(connectionKind) || isEnabledOAuthProvider(connectionKind);
}

/** The offerable catalog: every registered connection kind with no connection row.
 *  OAuth-brokered connection kinds only appear when the host actually offers them
 *  (env-enabled) — their descriptors register unconditionally so an existing
 *  account's state imports regardless, but a placeholder is a connect
 *  invitation. */
async function placeholderViews(
  registry: ConnectionRegistry,
  setupOf: SetupLookup,
): Promise<ConnectionViewBase[]> {
  const kinds = registry
    .registeredKinds()
    .filter((connectionKind) => registry.find(connectionKind).length === 0)
    .filter((connectionKind) => offersKind(registry, connectionKind));
  const offered = await Promise.all(kinds.map(kindOffered));
  return kinds
    .filter((_, index) => offered[index])
    .map((connectionKind) => {
      const descriptor = registry.getDescriptor(connectionKind);
      return descriptor ? placeholderView(connectionKind, descriptor, setupOf) : null;
    })
    .filter((view): view is ConnectionViewBase => view !== null);
}

/**
 * Every connection and every offerable placeholder, as `GET /connections`
 * serves them: the one projection of Rome's connections. Other surfaces (the
 * Concierge's connectors) build on this rather than reading connection state
 * on their own. `?platform=&accountId=` finds the connection that reaches an
 * account, so it lists no placeholders.
 */
export async function listConnectionViews(
  deps: Pick<
    ApiDeps,
    "connectionRegistry" | "setupManager" | "db" | "githubAppInstall" | "notionPages"
  >,
  filter: { platform?: string; accountId?: string } = {},
): Promise<ConnectionView[]> {
  const registry = requireConnectionRegistry(deps as ApiDeps);
  const setupOf = setupsStartedBy(deps.setupManager ?? null, await requestRomeCloudAccount());
  const channels = new ChannelRecordsRepository(deps.db, accountLinkOf(deps.connectionRegistry));
  const { platform, accountId } = filter;
  const connected = (
    await Promise.all(
      registry.all().map((conn) => serializeConnection(registry, conn, setupOf, channels)),
    )
  ).filter(
    (view) =>
      (platform === undefined || view.account?.platform === platform) &&
      (accountId === undefined || view.account?.id === accountId),
  );
  const placeholders = platform === undefined ? await placeholderViews(registry, setupOf) : [];
  // Stable ordering for the UI: by connection kind, then label, then id — the
  // registry's own iteration order is insertion-dependent. Placeholders sort
  // like a connection whose label is its connection kind and whose id is empty.
  return finishConnectionViews(
    registry,
    [...connected, ...placeholders].sort(
      (a, b) =>
        a.connectionKind.localeCompare(b.connectionKind) ||
        a.label.localeCompare(b.label) ||
        (a.id ?? "").localeCompare(b.id ?? ""),
    ),
    deps,
  );
}

/** Each working Notion connection's shared pages by its id, as Notion lists
 *  them. Notion is asked only where the reader is given. */
async function notionPagesOf(
  registry: ConnectionRegistry,
  views: ConnectionViewBase[],
  read: ApiDeps["notionPages"],
): Promise<Map<string, NotionPages>> {
  const found = new Map<string, NotionPages>();
  if (!read) return found;
  await Promise.all(
    views.map(async ({ id, connectionKind, state }) => {
      if (connectionKind !== "notion" || state !== "working" || !id) return;
      const conn = registry.all().find((c) => c.id === id);
      const pages = conn ? await read(conn) : null;
      if (pages) found.set(id, pages);
    }),
  );
  return found;
}

/** The views with what the platforms tell of them, and each one's status
 *  worked out from all of it. Every surface that serves a view finishes it
 *  here, so the status is the same answer on each. */
async function finishConnectionViews(
  registry: ConnectionRegistry,
  views: ConnectionViewBase[],
  reads: Pick<ApiDeps, "githubAppInstall" | "notionPages">,
): Promise<ConnectionView[]> {
  const connectionOf = (id: string | null) =>
    id ? registry.all().find((conn) => conn.id === id) : undefined;
  const accountSettings = (id: string | null): NeededSetting[] =>
    connectionOf(id)?.accountStatus().neededSettings?.() || [];
  const permissionMissing = ({ id, state }: ConnectionViewBase): boolean => {
    const conn = state === "working" ? connectionOf(id) : undefined;
    const descriptor = conn && registry.getDescriptor(conn.connectionKind);
    return descriptor ? lacksPermission(descriptor, conn) : false;
  };
  const accountChecking = (id: string | null): boolean =>
    connectionOf(id)?.accountStatus().checking?.() === true;
  const accountCommunities = (id: string | null): Community[] =>
    connectionOf(id)?.accountStatus().communities?.() || [];
  // GitHub and Notion are asked at once: neither waits on the other.
  const [installed, notionPages] = await Promise.all([
    withGithubAppInstall(views, reads.githubAppInstall),
    notionPagesOf(registry, views, reads.notionPages),
  ]);
  return installed.map((base) => {
    const pages = base.id ? notionPages.get(base.id) : undefined;
    const view = pages ? { ...base, notionPages: pages } : base;
    // Settings first: reading them may start the client's check, which this
    // same answer then reports.
    const settings = [
      ...(view.install ? githubAppSettings(view.install) : []),
      ...accountSettings(view.id),
    ];
    const checking =
      view.state === "working" &&
      (view.install?.installations === null || accountChecking(view.id));
    const communities = accountCommunities(view.id);
    return {
      ...view,
      ...(checking ? { checking: true as const } : {}),
      ...(communities.length > 0 ? { communities } : {}),
      status: connectionStatus({
        grant: view.state,
        accountUnknown: view.accountUnknown === true,
        permissionMissing: permissionMissing(view),
        settings,
      }),
    };
  });
}

export function connectionsRoutes(deps: ApiDeps): Hono {
  const app = new Hono();

  const findConnection = (registry: ConnectionRegistry, id: string): Connection | undefined =>
    registry.all().find((c) => c.id === id);
  const channels = new ChannelRecordsRepository(deps.db, accountLinkOf(deps.connectionRegistry));

  // `?platform=&accountId=` finds the connection that reaches an account, so
  // it lists no placeholders. An account id means nothing without its platform.
  app.get("/connections", async (c) => {
    const platform = c.req.query("platform");
    const accountId = c.req.query("accountId");
    if (accountId !== undefined && platform === undefined) {
      return c.json({ error: "Name the platform an account id is on." }, 400);
    }
    // Other sources answer over the network, so they are read alongside the local list.
    const otherKinds =
      platform === undefined
        ? Promise.all((deps.connectionSources ?? []).map((source) => source.kinds()))
        : null;
    const connections = await listConnectionViews(deps, { platform, accountId });
    c.header("Cache-Control", "no-store");
    if (!otherKinds) return c.json({ connections });
    const registry = requireConnectionRegistry(deps);
    const addsByUrl = deps.addedServices !== undefined && (await remoteMcpOffered());
    // Which kinds the list shows is decided here, not in the dashboard or
    // the iOS app, which draw `kinds` as given (docs/design/connections.md).
    const kinds = [
      ...kindEntries(connections, {
        excludesOf: (kind) => KIND_EXCLUDES[kind] ?? [],
        offers: (kind) => {
          const added = registry.getDescriptor(kind)?.added;
          if (!added) return offersKind(registry, kind);
          // One that is being disconnected takes no other account.
          const has = registry.find(kind).some((each) => each.state() !== null);
          return addsByUrl && has && !added.open;
        },
        finishesOn: (kind) => registry.getDescriptor(kind)?.finishesOn,
      }).filter((entry) => registry.getDescriptor(entry.kind)?.unlisted !== true),
      ...(await otherKinds).flat(),
    ];
    // What each kind does is written here, in the reader's language, so no
    // client keeps its own copy of the words.
    const language = await readerLanguage(c.req.header("accept-language"), deps.settingsRepo);
    return c.json({
      kinds: withAbout(kinds, language),
      connections,
      ...(addsByUrl ? { addByUrl: { start: "/api/connections/added" } } : {}),
    });
  });

  app.get("/connections/:id", async (c) => {
    const registry = requireConnectionRegistry(deps);
    const conn = findConnection(registry, c.req.param("id"));
    if (!conn) return c.json({ error: "Unknown connection." }, 404);
    const record = await loadGrant(registry, conn);
    const [view] = await finishConnectionViews(
      registry,
      [
        buildConnectionView(
          registry,
          conn,
          record,
          setupsStartedBy(deps.setupManager ?? null, await requestRomeCloudAccount()),
          channels.byConnection(conn.id) ?? null,
          agentOfKindIn(registry)(conn.connectionKind),
        ),
      ],
      deps,
    );
    c.header("Cache-Control", "no-store");
    return c.json({ connection: { ...view, grantDetails: buildGrantDetails(conn, record) } });
  });

  app.delete("/connections/:id", async (c) => {
    if (!isSameOriginMutationRequest(c.req.raw)) {
      return c.json({ error: "Cross-site requests are not allowed." }, 403);
    }
    const id = c.req.param("id");
    const source = sourceOwning(deps.connectionSources, id);
    if (source) return source.disconnect(c, id);
    const outcome = await disconnectConnection(
      requireConnectionRegistry(deps),
      deps.setupManager,
      id,
    );
    if (outcome.status === "not-found") return c.json({ error: "Unknown connection." }, 404);
    return c.json({ ok: true, ...(outcome.warning ? { warning: outcome.warning } : {}) });
  });

  return app;
}
