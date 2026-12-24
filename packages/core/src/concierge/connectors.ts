// The Concierge's list of services: Rome's connections as `GET /connections`
// projects them, with what the Concierge follows at a mailbox, then the
// services Composio connects. `GET /concierge/connectors` and the
// following_list action both read it through `ConciergeFollowing.list()`; the
// action answers the agent's view of it (`agentViewOf`).

import type {
  ConciergeCapabilityStatus,
  ConciergeConnectEntry,
  ConciergeConnectorDto,
  ConciergeConnectorsResponse,
  ConciergeFollowDto,
  ConciergeFollowKindDto,
  ConciergeWatchCapability,
} from "@rome/api-types/concierge";
import { startPath } from "@rome/api-types/connection-kind-entries";
import { serviceIconUrls } from "@rome/api-types/service-icons";
import type { ConnectionView } from "../api/routes/connections.js";
import type { WatchSource } from "./watch-sources.js";

/** A service Composio connects, such as Linear. */
export interface ProviderService {
  service: string;
  label: string;
  /** The service's mark, as `glyph:<id>` names it to `serviceIconUrls`. */
  glyph: string;
  state: "working" | "broken" | null;
  connect: Extract<ConciergeConnectEntry, { kind: "composio" }> | null;
}

/** The one kind of event a mailbox has. */
export const NEW_MAIL: ConciergeFollowKindDto = {
  kind: "new_mail",
  label: "New mail",
  default: true,
};

/**
 * A mailbox's status in the connection model's words. Not connected needs
 * access; connected but unable to receive events (no relay mailbox, the
 * account unreadable) is unlocked and degraded, with the reason.
 */
export function watchCapabilityStatus(source: WatchSource): ConciergeCapabilityStatus {
  switch (source.status) {
    case "ready":
      return { state: "unlocked" };
    case "not_connected":
      return { state: "needs-auth", missingGrants: [] };
    default:
      return {
        state: "unlocked",
        degradation: { reason: source.statusReason ?? source.status },
      };
  }
}

function watchCapability(
  source: WatchSource,
  follows: ConciergeFollowDto[],
): ConciergeWatchCapability {
  return {
    ...watchCapabilityStatus(source),
    ...(source.account ? { account: source.account } : {}),
    target: null,
    kinds: [NEW_MAIL],
    options: [],
    follows,
  };
}

/** The account a connection reaches, as a person reads it: a handle, an address, a name. */
function accountOf(view: ConnectionView): string | null {
  for (const display of Object.values(view.display)) {
    const text = display?.handle ?? display?.email ?? display?.displayName;
    if (text) return text;
  }
  return view.account?.id ?? null;
}

function connectOfView(view: ConnectionView): ConciergeConnectEntry | null {
  if (view.state === "working") return null;
  if (view.connect && !view.connect.available) return { kind: "rome_oauth", ...view.connect };
  // An account to fix starts at itself; a record a disconnect left with no
  // access counts as none, as Settings has it, and starts at its kind.
  const start = startPath(view.state && view.id ? view.id : view.connectionKind);
  return view.connect
    ? { kind: "rome_oauth", ...view.connect, start }
    : { kind: "dashboard", start };
}

const isWatchable = (entry: ConciergeConnectorDto) =>
  entry.capabilities.watch.state !== "unsupported";

/**
 * Every service, unfiltered: each connection and placeholder, with the watch
 * capability of a mailbox that can be followed, then each Composio service.
 * Watchable services come first.
 */
export function mergeConnectors(input: {
  connections: ConnectionView[];
  services: ProviderService[];
  sources: WatchSource[];
  followsOf(source: WatchSource): ConciergeFollowDto[];
}): ConciergeConnectorDto[] {
  const fromConnections: ConciergeConnectorDto[] = input.connections.map((view) => {
    const source = input.sources.find(
      (s) => s.source === view.connectionKind && (!s.connectionId || s.connectionId === view.id),
    );
    return {
      service: view.connectionKind,
      label: view.kindLabel,
      icon: `brand:${view.connectionKind}`,
      ...serviceIconUrls(`brand:${view.connectionKind}`),
      origin: "connection",
      connectionId: view.id,
      state: view.state,
      account: accountOf(view),
      connect: connectOfView(view),
      capabilities: {
        chat: view.capabilities.chat,
        act: view.capabilities.act,
        watch: source ? watchCapability(source, input.followsOf(source)) : view.capabilities.watch,
      },
    };
  });
  // A Composio service may share a name with a different Rome connection
  // (Discord the toolkit, Discord the chat channel): both are listed, told
  // apart by `origin`.
  const fromComposio: ConciergeConnectorDto[] = input.services.map((service) => ({
    service: service.service,
    label: service.label,
    icon: `glyph:${service.glyph}`,
    ...serviceIconUrls(`glyph:${service.glyph}`),
    origin: "composio",
    connectionId: null,
    state: service.state,
    account: null,
    connect: service.connect,
    capabilities: {
      chat: { state: "unsupported" },
      // Composio's access is all or nothing: connected, it lets a task chat act.
      act:
        service.state === "working"
          ? { state: "unlocked" }
          : { state: "needs-auth", missingGrants: [] },
      watch: { state: "unsupported" },
    },
  }));
  const listed = [...fromConnections, ...fromComposio];
  // Of a service's accounts the broken come first: the phone apps and connect_service take a
  // service's first entry as the one to connect.
  const place = ({ origin, service }: ConciergeConnectorDto) =>
    listed.findIndex((entry) => entry.origin === origin && entry.service === service);
  const all = [...listed].sort(
    (a, b) => place(a) - place(b) || Number(b.state === "broken") - Number(a.state === "broken"),
  );
  return [...all.filter(isWatchable), ...all.filter((entry) => !isWatchable(entry))];
}

/**
 * The following list as the Concierge reads it, leaving out what only a
 * client draws with: each entry's icon, connection id and how to connect it.
 * Without `service`, each watch capability also leaves out its catalog
 * (target format, kinds and options). With `service`, only that service's
 * entries, catalog included. A Composio toolkit and a connection may share a
 * name, so `origin` stays wherever two entries do.
 */
export function agentViewOf(list: ConciergeConnectorsResponse, service?: string) {
  const entries = service
    ? list.connectors.filter((entry) => entry.service === service)
    : list.connectors;
  if (service && entries.length === 0) {
    throw new Error(`No service ${service}. Call the list without service for their names.`);
  }
  const shared = new Set(
    list.connectors
      .map((entry) => entry.service)
      .filter((name, index, names) => names.indexOf(name) !== index),
  );
  return {
    connectors: entries.map((entry) => {
      const { target, kinds, options, ...watch } = entry.capabilities.watch;
      return {
        service: entry.service,
        ...(entry.label !== entry.service ? { label: entry.label } : {}),
        ...(shared.has(entry.service) ? { origin: entry.origin } : {}),
        state: entry.state,
        ...(entry.account ? { account: entry.account } : {}),
        capabilities: {
          chat: entry.capabilities.chat,
          act: entry.capabilities.act,
          watch: service ? entry.capabilities.watch : watch,
        },
      };
    }),
    rules: list.rules,
  };
}
