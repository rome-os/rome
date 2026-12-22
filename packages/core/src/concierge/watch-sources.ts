// What the enabled apps' watch providers say can be watched: each service with
// its status, account, kinds and options, read through the providers' own
// actions and kept for a short while. Core never names a provider or a service.

import { AsyncLocalStorage } from "node:async_hooks";
import type { ConciergeFollowKindDto } from "@rome/api-types/concierge";
import { withoutSessionActor } from "../access/session-actor.js";
import { createLogger } from "../logger.js";
import type { ProviderService, ProviderWatchSection } from "./connectors.js";

const log = createLogger("watch-sources");

/** Sources change with connections, so their list is reused for at most this long. */
const SOURCES_TTL_MS = 30_000;
/** How old the sources a turn's `<connections>` header lists may be before it starts a read. */
const HEADER_SOURCES_TTL_MS = 10 * 60_000;
/** How long after boot the subscriptions at the sources are restored, and how often after. */
const RESTORE_DELAY_MS = 60_000;
const RESTORE_INTERVAL_MS = 6 * 60 * 60_000;

export type ActionOutcome = { status: string; data?: unknown; error?: string };

export type WatchTrigger = { eventName: string; filter?: { field: string; equals: string }[] };

/** The actions one app provides watch through, qualified by the app's id. */
export interface WatchProvider {
  appId: string;
  actions: { sources: string; ensure: string; normalize: string; release: string };
  /** Shipped with Rome. Only such a provider may take over a gone source's follows. */
  firstParty?: boolean;
}

/**
 * The watch providers among the enabled apps: each app that declares
 * `watchProvider` in its manifest, with its action names qualified by its id.
 * Core never names a provider. Core runs these actions as the Concierge, so an
 * app whose four names are not all its own actions provides nothing.
 */
export function watchProvidersOf(
  apps: readonly {
    appId: string;
    firstParty?: boolean;
    manifest: { watchProvider?: WatchProvider["actions"] };
  }[],
  /** Who registered an action, as the action registry says. */
  ownerOf: (action: string) => { ownerType: string; ownerId: string } | undefined,
): WatchProvider[] {
  return apps.flatMap((app) => {
    const declared = app.manifest.watchProvider;
    if (!declared) return [];
    const isOwn = (name: string) => {
      const owner = ownerOf(name);
      return owner?.ownerType === "app" && owner.ownerId === app.appId;
    };
    const actions = {
      sources: `${app.appId}:${declared.sources}`,
      ensure: `${app.appId}:${declared.ensure}`,
      normalize: `${app.appId}:${declared.normalize}`,
      release: `${app.appId}:${declared.release}`,
    };
    const foreign = Object.values(actions).filter((name) => !isOwn(name));
    if (foreign.length > 0) {
      log.warn("watch provider names actions it does not have", { appId: app.appId, foreign });
      return [];
    }
    return [{ appId: app.appId, actions, ...(app.firstParty ? { firstParty: true } : {}) }];
  });
}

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

/** A watch section, for following: its service is the follow's source. */
export interface WatchSource extends ProviderWatchSectionWithTriggers {
  source: string;
  provider: WatchProvider;
}

/** What every provider answered at one time. */
export interface SourcesRead {
  at: number;
  services: ProviderService[];
  watch: WatchSource[];
  retired: RetiredSource[];
}

export interface WatchSourcesDeps {
  /** The apps that declare `watchProvider` in their manifest, read live. */
  providers(): WatchProvider[];
  /**
   * Runs an action as the Concierge. `omitFromRecord` names arguments whose
   * values the execution record leaves out, such as an event's payload.
   */
  runAction(
    name: string,
    args: Record<string, unknown>,
    options?: { omitFromRecord?: readonly string[]; whenWorkersBusy?: "queue" },
  ): Promise<ActionOutcome>;
  now?: () => number;
}

export type WatchSources = ReturnType<typeof createWatchSources>;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const failure = (name: string, outcome: ActionOutcome) =>
  outcome.error ?? `${name} returned ${outcome.status}`;

/** The source as it is once these kinds were just subscribed: none of them is undelivered. */
export const withArmed = (source: WatchSource, kinds: string[]): WatchSource =>
  source.undelivered
    ? {
        ...source,
        undelivered: {
          ...source.undelivered,
          kinds: source.undelivered.kinds.filter((k) => !kinds.includes(k)),
        },
      }
    : source;

/** Create it at boot: the providers' actions run in the async context it is created in. */
export function createWatchSources(deps: WatchSourcesDeps) {
  const now = deps.now ?? (() => Date.now());
  // A caller may be an action in its execution's async context, which may not
  // call other actions. The providers' actions run in the context of boot instead.
  const outsideAction = AsyncLocalStorage.snapshot();
  const run = (
    provider: WatchProvider,
    action: keyof WatchProvider["actions"],
    args: Record<string, unknown>,
    options?: { omitFromRecord?: readonly string[]; whenWorkersBusy?: "queue" },
  ) => outsideAction(() => deps.runAction(provider.actions[action], args, options));

  const inspectors: ((watch: WatchSource[]) => void)[] = [];
  const listeners: ((before: SourcesRead | null, after: SourcesRead) => void)[] = [];
  const tellChanged = (before: SourcesRead | null, after: SourcesRead) => {
    for (const listener of listeners) listener(before, after);
  };

  let sourcesCache: SourcesRead | null = null;
  /** The services of the last read every provider answered, which a turn's header lists. */
  let lastGoodServices: ProviderService[] | null = null;
  /** Every provider's services and watch sections, the first provider winning a shared service. */
  const read = async (fresh = false, waitForWorker = false) => {
    if (!fresh && sourcesCache && now() - sourcesCache.at < SOURCES_TTL_MS) return sourcesCache;
    const services: ProviderService[] = [];
    const watch: WatchSource[] = [];
    const retired: RetiredSource[] = [];
    let failed = false;
    for (const provider of deps.providers()) {
      // Only a caller outside any action may wait for a worker, as the mail collector is.
      const options = waitForWorker ? { whenWorkersBusy: "queue" as const } : undefined;
      const outcome = await run(provider, "sources", {}, options).catch((error: unknown) => ({
        status: "error",
        error: messageOf(error),
      }));
      if (outcome.status !== "ok") {
        failed = true;
        log.warn("watch provider unavailable", {
          appId: provider.appId,
          error: (outcome as ActionOutcome).error,
        });
        continue;
      }
      const data = ((outcome as ActionOutcome).data ?? {}) as Partial<ProviderSources>;
      for (const service of Array.isArray(data.services) ? data.services : []) {
        if (!services.some((s) => s.service === service.service)) services.push(service);
      }
      for (const section of Array.isArray(data.watch) ? data.watch : []) {
        if (watch.some((s) => s.source === section.service)) continue;
        watch.push({ ...section, source: section.service, provider });
      }
      // Only a provider shipped with Rome may end the guardian's follows.
      for (const entry of provider.firstParty && Array.isArray(data.retires) ? data.retires : []) {
        if (typeof entry?.source !== "string" || retired.some((r) => r.source === entry.source)) {
          continue;
        }
        retired.push({
          source: entry.source,
          label: typeof entry.label === "string" && entry.label ? entry.label : entry.source,
        });
      }
    }
    for (const inspect of inspectors) inspect(watch);
    const previous = sourcesCache;
    // Only a read every provider answered is what the header lists: one that
    // could not answer, such as while the action workers are busy, would read
    // its toolkits as not connected. A read itself, which a connect checks,
    // answers only what this read found.
    if (!failed) lastGoodServices = services;
    sourcesCache = { at: now(), services, watch, retired };
    tellChanged(previous, sourcesCache);
    return sourcesCache;
  };
  /** The sources read again in the background while their read is stale, one read at a time. */
  let refreshing: Promise<unknown> | null = null;
  const refreshSourcesIfStale = (maxAgeMs = SOURCES_TTL_MS) => {
    if (refreshing || (sourcesCache && now() - sourcesCache.at < maxAgeMs)) return;
    refreshing = read(true)
      .catch((error: unknown) => log.warn("watch sources not read", { error: messageOf(error) }))
      .finally(() => {
        refreshing = null;
      });
  };
  const watched = async (fresh = false): Promise<WatchSource[]> => (await read(fresh)).watch;
  return {
    run,
    /** Every provider's services and watch sections; a read is reused for a short while unless `fresh`. */
    read,
    /** The watch sections alone. */
    watched,
    /** The last read, or null before the first ends. */
    last: () => sourcesCache,
    refreshIfStale: refreshSourcesIfStale,
    /**
     * The services providers connect themselves that are connected, from the
     * last read every provider answered; null before one ends. A read older
     * than ten minutes starts another in the background.
     */
    connectedServices(): ProviderService[] | null {
      // Every turn's header reads this, so it asks the providers again far
      // less often than a read of the sources does: the paths where a
      // service gets connected read them fresh themselves.
      refreshSourcesIfStale(HEADER_SOURCES_TTL_MS);
      return lastGoodServices ? lastGoodServices.filter((service) => service.state !== null) : null;
    },
    /** The caller just subscribed these kinds of a source, so the last read shows them delivered. */
    markArmed(source: WatchSource, kinds: string[]) {
      if (!sourcesCache || kinds.length === 0) return;
      const previous = sourcesCache;
      sourcesCache = {
        ...previous,
        watch: previous.watch.map((s) => (s.source === source.source ? withArmed(s, kinds) : s)),
      };
      tellChanged(previous, sourcesCache);
    },
    /** `inspect` sees each new read's sections before anyone else, and may change a source's status. */
    inspect(inspect: (watch: WatchSource[]) => void) {
      inspectors.push(inspect);
    },
    onRead(listener: (before: SourcesRead | null, after: SourcesRead) => void) {
      listeners.push(listener);
    },
  };
}

/**
 * Restores the subscriptions at the sources, which another app may remove
 * without a word, or an announcement may have missed. It runs after boot,
 * every six hours, and when `restore` is called because a service's connection
 * changed. The sources are read once each time, and every one of `restorers`
 * works from that read, in turn, whether the one before it failed or not.
 */
export function startSourceRestore(
  sources: Pick<WatchSources, "read">,
  restorers: readonly ((read: SourcesRead) => Promise<void>)[],
): { restore(): Promise<void>; stop(): void } {
  const restore = async () => {
    // It runs outside any action, so it may wait for a free worker.
    const read = await sources.read(true, true);
    for (const restorer of restorers) {
      await restorer(read).catch((error: unknown) =>
        log.warn("subscriptions not restored", { error: messageOf(error) }),
      );
    }
  };
  const run = () =>
    void restore().catch((error: unknown) =>
      log.warn("sources not read to restore", { error: messageOf(error) }),
    );
  const first = withoutSessionActor(() => setTimeout(run, RESTORE_DELAY_MS));
  const timer = withoutSessionActor(() => setInterval(run, RESTORE_INTERVAL_MS));
  first.unref?.();
  timer.unref?.();
  return {
    restore,
    stop() {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
