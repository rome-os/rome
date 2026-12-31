// The `<connections>` header a Concierge or main-agent turn opens with: each
// service Rome holds a connection to and how it stands, then each one Rome
// connects itself that has no connection, read from Rome's own records, never
// by asking a provider. It is sticky (sticky-headers.ts): a
// thread reads it again only when it changes. It is a hint for planning: the
// result of the call that uses a service is what counts
// (connections/connection-required.ts).

import { isUnlisted } from "../api/offered-kinds.js";
import type { Listing } from "../connections/listing.js";
import type { GrantCustody, ProfileRecord } from "../connections/types.js";
import { isOAuthProvider } from "../connections/oauth/oauth-providers.js";
import { createLogger } from "../logger.js";

const log = createLogger("connections-header");

/** How a service stands, in the order the header lists them. */
const STATES = ["working", "broken", "not connected"] as const;
type ServiceState = (typeof STATES)[number];

/** One service the header lists. */
export interface ListedService {
  /** The name `connect_service` takes for it: a connection kind, or a connector toolkit's slug. */
  kind: string;
  /** Its name as Settings shows it. */
  label: string;
  state: ServiceState;
  /** The account it reaches, as a person reads it. */
  account?: string | null;
  /** A service the Connector app connects through Composio. */
  connector?: boolean;
  /** Leads the name of each of its tools, as `gmail` in `gmail:send`. The account
   *  goes beside a call's arguments. */
  service?: string;
  /** How to connect it, for one that is not connected. */
  connect?: string;
  /** What Rome can do with it and what it cannot (`Listing.agentSummary`). */
  summary?: string;
  /** The channel the account is. Named only beside another account on its platform,
   *  where the platform alone does not say which one a message goes out from. */
  channel?: string;
  /** What to know to use it outside its tools. */
  usage?: string;
}

/** What the header reads its services from. */
export interface ConnectionsHeaderSources {
  /** Rome's connections that give access, working or broken, and the services
   *  it could connect. */
  connections(): Promise<ListedService[]>;
  /**
   * The connector's toolkits that are connected, as last read, without
   * waiting for a read; null before the first read ends.
   */
  connectorServices?(): ListedService[] | null;
}

/** Keeps a value from closing or breaking out of its line. */
function clean(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/</g, "‹")
    .trim();
}

/** One line per service, by state, each in the order given. */
export function connectionsBlock(
  services: readonly ListedService[],
  /** Whether the connector's toolkits were read; false lists none and says so. */
  connectorRead = true,
): string {
  const ordered = STATES.flatMap((state) => services.filter((service) => service.state === state));
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const service of ordered) {
    const account = service.account ? clean(service.account) : "";
    // Rome's own connection and a connector toolkit may share a kind (LinkedIn).
    const key = `${service.kind}\u0000${service.state}\u0000${account}\u0000${service.connector === true}\u0000${service.channel ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(
      [
        `- ${clean(service.kind)}`,
        clean(service.label),
        service.state,
        ...(account ? [account] : []),
        ...(service.connector ? ["via connector"] : []),
        ...(service.channel ? [`channel ${clean(service.channel)}`] : []),
        ...(service.service ? [`actions ${service.service}:*`] : []),
        ...(service.connect ? [clean(service.connect)] : []),
        ...(service.summary ? [clean(service.summary)] : []),
        ...(service.usage ? [clean(service.usage)] : []),
      ].join(" · "),
    );
  }
  if (!connectorRead) lines.push("- connector toolkits: not read yet");
  if (lines.length === 0) return "<connections/>";
  return ["<connections>", ...lines, "</connections>"].join("\n");
}

/** The header for this turn, or null when no source can be read. */
export async function readConnectionsHeader(
  sources: ConnectionsHeaderSources,
): Promise<string | null> {
  const own = await sources.connections().catch((error: unknown) => {
    log.warn("connections header not read", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  if (own === null) return null;
  const connector = sources.connectorServices ? sources.connectorServices() : [];
  return connectionsBlock([...own, ...(connector ?? [])], connector !== null);
}

/** What {@link registryServices} reads of Rome's connections. */
export interface HeaderRegistry {
  all(): readonly {
    id: string;
    connectionKind: string;
    readonly profile?: ProfileRecord;
    state(): "working" | "broken" | null;
  }[];
  getDescriptor(kind: string): {
    label?: string;
    serviceId?: string;
    custody?: Pick<GrantCustody, "usage">;
    reviveProfile?(record: never): {
      displayName?: string | null;
      handle?: string | null;
      email?: string | null;
    };
  } | null;
  listingOf(kind: string): Pick<Listing, "agentSummary">;
  grantOf(id: string): Promise<{ profile?: unknown } | null>;
}

/** What each connection's custody has to say of its copies, by the connection's id. */
function usageOf(registry: HeaderRegistry): Map<string, string> {
  const sharing = new Map<
    Pick<GrantCustody, "usage">,
    { id: string; profile: ProfileRecord; works: boolean }[]
  >();
  for (const connection of registry.all()) {
    const custody = registry.getDescriptor(connection.connectionKind)?.custody;
    const state = connection.state();
    if (!custody?.usage || state === null) continue;
    const accounts = sharing.get(custody) ?? [];
    accounts.push({
      id: connection.id,
      profile: connection.profile ?? {},
      works: state === "working",
    });
    sharing.set(custody, accounts);
  }
  const said = new Map<string, string>();
  for (const [custody, accounts] of sharing)
    custody.usage?.(accounts).forEach((words, index) => {
      if (words) said.set(accounts[index].id, words);
    });
  return said;
}

/**
 * Rome's connections that give access, each with the account it reaches as
 * Settings names it, and its channel where several share a platform. A
 * connection a disconnect kept with no access, and a kind Settings does not
 * list, are left out.
 */
export async function registryServices(
  registry: HeaderRegistry,
  heldAs: (connectionId: string) => { service: string; account: string } | undefined = () =>
    undefined,
  channelOf: (connectionId: string) => { id: string; platform: string } | null = () => null,
): Promise<ListedService[]> {
  const connections = registry.all().filter((connection) => connection.state() !== null);
  const channels = new Map(connections.map(({ id }) => [id, channelOf(id)]));
  /** The channel of a connection that shares its platform with another. */
  const sharedChannel = (id: string) => {
    const own = channels.get(id);
    const onPlatform = [...channels.values()].filter((each) => each?.platform === own?.platform);
    return own && onPlatform.length > 1 ? own.id : undefined;
  };
  const usage = usageOf(registry);
  const listed = await Promise.all(
    connections.map(async (connection): Promise<ListedService | null> => {
      const state = connection.state();
      if (state === null) return null;
      const descriptor = registry.getDescriptor(connection.connectionKind);
      if (isUnlisted(connection.connectionKind)) return null;
      const { agentSummary } = registry.listingOf(connection.connectionKind);
      const profile = descriptor?.reviveProfile
        ? (await registry.grantOf(connection.id).catch(() => null))?.profile
        : undefined;
      // A stored profile its kind no longer reads names no account; the
      // connection is still listed.
      let display:
        | { displayName?: string | null; handle?: string | null; email?: string | null }
        | undefined;
      try {
        display = profile ? descriptor?.reviveProfile?.(profile as never) : undefined;
      } catch {
        display = undefined;
      }
      const held = heldAs(connection.id);
      const channel = sharedChannel(connection.id);
      return {
        kind: connection.connectionKind,
        label: descriptor?.label ?? connection.connectionKind,
        state,
        account: held?.account ?? display?.email ?? display?.handle ?? display?.displayName ?? null,
        ...(channel ? { channel } : {}),
        ...(held ? { service: held.service } : {}),
        ...(agentSummary ? { summary: agentSummary } : {}),
        ...(usage.has(connection.id) ? { usage: usage.get(connection.id) } : {}),
      };
    }),
  );
  return listed
    .filter((service): service is ListedService => service !== null)
    .sort((a, b) => a.kind.localeCompare(b.kind));
}

/**
 * The kinds Rome could connect and holds no connection of, so that an agent can
 * offer one. A service reached in two ways, as GitHub is, is listed once, and
 * not at all while either way is connected.
 */
export async function notConnectedServices(
  registry: Pick<HeaderRegistry, "all" | "getDescriptor" | "listingOf"> & {
    registeredKinds(): string[];
  },
  /** Whether this Rome can connect the kind (api/offered-kinds.ts). */
  offers: (kind: string) => boolean | Promise<boolean>,
): Promise<ListedService[]> {
  // Kinds of one service have its id. Discord's old bot has none, so it stays apart
  // from Rome's Discord app, whose service id is the old bot's kind.
  const serviceOf = (kind: string) => {
    const serviceId = registry.getDescriptor(kind)?.serviceId;
    return serviceId ? `service:${serviceId}` : `kind:${kind}`;
  };
  const listed = new Set(
    registry
      .all()
      .filter((connection) => connection.state() !== null)
      .map((connection) => serviceOf(connection.connectionKind)),
  );
  const services: ListedService[] = [];
  for (const kind of registry.registeredKinds().sort((a, b) => a.localeCompare(b))) {
    const descriptor = registry.getDescriptor(kind);
    if (isUnlisted(kind) || listed.has(serviceOf(kind)) || !(await offers(kind))) continue;
    listed.add(serviceOf(kind));
    const { agentSummary } = registry.listingOf(kind);
    services.push({
      kind,
      label: descriptor?.label ?? kind,
      state: "not connected",
      // The Concierge's connect_service takes every kind, a task's only a sign-in,
      // and both read this line.
      connect: isOAuthProvider(kind)
        ? "connect with connect_service"
        : "connect with connect_service if it takes this kind, else in Settings → Connections",
      ...(agentSummary ? { summary: agentSummary } : {}),
    });
  }
  return services;
}
