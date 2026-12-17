// What Rome's connections let a follower watch, and how. Following asks these
// providers and never names a service. Contract: docs/design/connections.md
// (Watch) and docs/adrs/act-and-watch-live-in-core.md.

import { createLogger } from "../../logger.js";

const log = createLogger("watch-providers");

/** What `normalize` answers: the event in the common shape, or why it is dropped. */
export type WatchNormalized =
  | { keep: true; event: Record<string, unknown> }
  | { keep: false; reason: string };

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
   * watches. Following reads the shape and checks it: it comes from the
   * provider unchecked.
   */
  sources(): Promise<unknown>;
  /** Checks, or with `dryRun` false makes, the subscription behind the kinds of one target. */
  ensure(request: WatchEnsureRequest): Promise<void>;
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
    sources: () => run(names.sources, {}),
    ensure: async (request) => void (await run(names.ensure, { ...request })),
    // The event itself (a whole mail, say) stays out of the execution record.
    normalize: async (request) =>
      (await run(
        names.normalize,
        { ...request },
        { omitFromRecord: ["payload"] },
      )) as WatchNormalized,
    release: async (request) => void (await run(names.release, { ...request })),
  };
}
