// What Rome's connections let a follower watch, and how. Following asks these
// providers and never names a service. Contract: docs/design/connections.md
// (Watch) and docs/adrs/act-and-watch-live-in-core.md.

import type {
  ConciergeConnectEntry,
  ConciergeFollowKindDto,
  ConciergeFollowOptionDto,
} from "@rome/api-types/concierge";
import { createLogger } from "../../logger.js";

const log = createLogger("watch-providers");

// The catalog a provider answers from `sources`.

/** A service a watch provider connects itself, such as a Composio toolkit. */
export interface ProviderService {
  service: string;
  label: string;
  /** The provider's id for the service's mark, such as a Composio catalog glyph. */
  glyph?: string;
  state: "working" | "broken" | null;
  connect: Extract<ConciergeConnectEntry, { kind: "composio" }> | null;
}

/** The watch section a provider gives for one service, before follows are added. */
export interface ProviderWatchSection {
  collection?: "mail";
  service: string;
  label: string;
  status: "ready" | "not_connected" | "no_relay" | "error";
  statusReason?: string;
  /** The kinds whose events are not arriving because their subscription at the source is missing, with what to do. */
  undelivered?: { kinds: string[]; reason: string };
  account?: string;
  target: { format: string; example: string } | null;
  kinds: ConciergeFollowKindDto[];
  options: ConciergeFollowOptionDto[];
  /**
   * Sources this one took over, such as a service that moved to another
   * connection. Their follows move here (`moveReplacedFollows`).
   */
  replaces?: string[];
}

export type WatchTrigger = { eventName: string; filter?: { field: string; equals: string }[] };

/**
 * What a provider's `sources` action answers: the services it connects itself,
 * and the watch section of each service it watches, with the raw events behind
 * each kind.
 */
export interface ProviderSources {
  services: ProviderService[];
  watch: ProviderWatchSectionWithTriggers[];
  /**
   * Sources it no longer lets anyone follow, each with its name as people
   * read it. Their follows end, once, with a notice (`retireFollows`). Only a
   * provider shipped with Rome may retire a source.
   */
  retires?: RetiredSource[];
}

/** A source a provider retired. */
export interface RetiredSource {
  source: string;
  label: string;
}

/** A provider's watch section, with the raw events behind each kind. */
export interface ProviderWatchSectionWithTriggers extends Omit<ProviderWatchSection, "kinds"> {
  kinds: (ConciergeFollowKindDto & { triggers: WatchTrigger[] })[];
}

/** A watched event in the common shape: always an id and a kind, then whatever else the service tells. */
export type WatchedEvent = { id: string; kind: string } & Record<string, unknown>;

/** What `normalize` answers: the event in the common shape, or why it is dropped. */
export type WatchNormalized = { keep: true; event: WatchedEvent } | { keep: false; reason: string };

interface WatchEnsureRequest {
  source: string;
  target: string;
  kinds: string[];
  /** Only check that the subscription could be made; change nothing. */
  dryRun: boolean;
}

interface WatchNormalizeRequest {
  source: string;
  eventName: string;
  /** The raw event as the bus carried it. A provider never records it. */
  payload: unknown;
  account: string;
  kinds: string[];
}

interface WatchReleaseRequest {
  source: string;
  target: string;
  /** Who no longer needs the subscription. */
  consumer: string;
}

/**
 * One provider of watch. Each call throws when it fails, with what went wrong.
 */
export interface WatchProvider {
  /** Names the provider in logs. */
  readonly id: string;
  /** Shipped with Rome. Only such a provider may retire a source or take over a gone source's follows. */
  readonly firstParty?: boolean;
  /**
   * The services it connects, and the watch section of each service it
   * watches, and the sources it retired.
   */
  sources(): Promise<ProviderSources>;
  /** Checks, or with `dryRun` false makes, the subscription behind the kinds of one target. */
  ensure(request: WatchEnsureRequest): Promise<void>;
  /**
   * Puts one raw event in the common shape. Any failure is thrown and the
   * routine runs again: there is no final failure, so an event a provider
   * will never read is answered as dropped, with the reason.
   */
  normalize(request: WatchNormalizeRequest): Promise<WatchNormalized>;
  /** Says a follower no longer needs a target's subscription. */
  release(request: WatchReleaseRequest): Promise<void>;
}

/** The four action names an app declares under `watchProvider`, unqualified. */
export interface AppWatchActions {
  sources: string;
  ensure: string;
  normalize: string;
  release: string;
}

/**
 * Runs a qualified action. `omitFromRecord` names arguments whose values the
 * execution record leaves out.
 */
export type RunWatchAction = (
  name: string,
  args: Record<string, unknown>,
  options?: { omitFromRecord?: readonly string[] },
) => Promise<{ status: string; data?: unknown; error?: string }>;

/**
 * The watch providers among `apps`: each app that declares `watchProvider`,
 * served through its own actions. An app whose four names are not all its own
 * actions provides nothing. Deprecated path: the Connector app is the only
 * such app, and its watch moves into Connections (rome-os/rome#3552).
 */
export function appWatchProviders(
  apps: readonly {
    appId: string;
    firstParty?: boolean;
    manifest: { watchProvider?: AppWatchActions };
  }[],
  /** Who registered an action, as the action registry says. */
  ownerOf: (action: string) => { ownerType: string; ownerId: string } | undefined,
  runAction: RunWatchAction,
): WatchProvider[] {
  return apps.flatMap((app) => {
    const declared = app.manifest.watchProvider;
    if (!declared) return [];
    const names: AppWatchActions = {
      sources: `${app.appId}:${declared.sources}`,
      ensure: `${app.appId}:${declared.ensure}`,
      normalize: `${app.appId}:${declared.normalize}`,
      release: `${app.appId}:${declared.release}`,
    };
    const foreign = Object.values(names).filter((name) => {
      const owner = ownerOf(name);
      return owner?.ownerType !== "app" || owner.ownerId !== app.appId;
    });
    if (foreign.length > 0) {
      log.warn("watch provider names actions it does not have", {
        appId: app.appId,
        foreign,
      });
      return [];
    }
    return [appWatchProvider(app.appId, names, runAction, app.firstParty === true)];
  });
}

/** A provider served by an app's four qualified actions. */
export function appWatchProvider(
  appId: string,
  names: AppWatchActions,
  runAction: RunWatchAction,
  firstParty = false,
): WatchProvider {
  const run = async (
    name: string,
    args: Record<string, unknown>,
    options?: { omitFromRecord?: readonly string[] },
  ): Promise<unknown> => {
    const outcome = await runAction(name, args, options);
    if (outcome.status !== "ok")
      throw new Error(outcome.error ?? `${name} returned ${outcome.status}`);
    return outcome.data;
  };
  return {
    id: appId,
    ...(firstParty ? { firstParty: true } : {}),
    sources: async () => sourcesOf(names.sources, await run(names.sources, {})),
    ensure: async (request) => void (await run(names.ensure, { ...request })),
    // The event itself (a whole mail, say) stays out of the execution record.
    normalize: async (request) => {
      const outcome = await runAction(
        names.normalize,
        { ...request },
        {
          omitFromRecord: ["payload"],
        },
      );
      // An approval now asked for decides the event; a retry would ask again.
      if (outcome.status === "pending_approval") {
        return { keep: false, reason: `${names.normalize} waits for approval` };
      }
      if (outcome.status !== "ok") {
        throw new Error(outcome.error ?? `${names.normalize} returned ${outcome.status}`);
      }
      return normalizedOf(names.normalize, outcome.data);
    },
    release: async (request) => void (await run(names.release, { ...request })),
  };
}

/** Checks what an app's normalize action answered; throws on any other shape. */
function normalizedOf(name: string, data: unknown): WatchNormalized {
  const answer = (data ?? {}) as { keep?: unknown; reason?: unknown; event?: unknown };
  if (answer.keep === false) {
    return { keep: false, reason: typeof answer.reason === "string" ? answer.reason : "dropped" };
  }
  const event = answer.event as Record<string, unknown> | undefined;
  // An app may give a number for the id, as a platform's own id often is.
  const id =
    typeof event?.id === "number" && Number.isFinite(event.id) ? String(event.id) : event?.id;
  if (
    answer.keep !== true ||
    !isObject(event) ||
    typeof id !== "string" ||
    typeof event.kind !== "string"
  ) {
    throw new Error(`${name} answered no event with an id and a kind`);
  }
  return { keep: true, event: { ...event, id } as WatchedEvent };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Checks what an app's sources action answered: lists where lists belong, and
 * each service and watch section named by a string. Throws on any other shape.
 */
function sourcesOf(name: string, data: unknown): ProviderSources {
  const answer = data ?? {};
  const refuse = (what: string) => new Error(`${name} answered ${what}`);
  if (!isObject(answer)) throw refuse("no object");
  const { services = [], watch = [], retires } = answer;
  if (
    !Array.isArray(services) ||
    !services.every((s) => isObject(s) && typeof s.service === "string")
  ) {
    throw refuse("a service without a name");
  }
  if (
    !Array.isArray(watch) ||
    !watch.every(
      (w) =>
        isObject(w) &&
        typeof w.service === "string" &&
        typeof w.label === "string" &&
        Array.isArray(w.kinds) &&
        w.kinds.every(
          (k) => isObject(k) && typeof k.kind === "string" && Array.isArray(k.triggers),
        ) &&
        Array.isArray(w.options) &&
        w.options.every((o) => isObject(o) && typeof o.key === "string") &&
        (w.undelivered === undefined ||
          (isObject(w.undelivered) &&
            typeof w.undelivered.reason === "string" &&
            Array.isArray(w.undelivered.kinds) &&
            w.undelivered.kinds.every((k) => typeof k === "string"))),
    )
  ) {
    throw refuse(
      "a watch section without a service, a label, kinds or options, or with undelivered kinds of the wrong shape",
    );
  }
  if (
    retires !== undefined &&
    (!Array.isArray(retires) || !retires.every((r) => isObject(r) && typeof r.source === "string"))
  ) {
    throw refuse("retired sources without a name");
  }
  return {
    services,
    watch,
    ...(retires !== undefined ? { retires } : {}),
  } as ProviderSources;
}
