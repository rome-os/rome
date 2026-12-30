import type { EventFilterCondition } from "@rome-os/app-runtime";
import { matchesSource } from "../routines/event-bus-trigger-provider.js";
import type { EventSource, ServiceEvents } from "../routines/event-source.js";
import type { RomeAppEventSource } from "../apps/types.js";
import { createLogger } from "../logger.js";

const log = createLogger("event-sources");

/** Of the names of services' events, whoever delivers them. */
const SERVICE_EVENT_PREFIX = "provider:event:";

/** An `eventSources` entry from an enabled app's app.yaml, tagged with the app. */
export type DeclaredEventSource = Omit<RomeAppEventSource, "types"> & {
  /** Who publishes it. */
  appId: string;
};

/** Runs the source's `ensureAction`. Injected so the caller decides who the
 * call is attributed to. Throws, or returns an `error` status, on failure. */
export type RunEnsureAction = (
  actionName: string,
  args: Record<string, unknown>,
) => Promise<{ status: string; data?: unknown; error?: string }>;

/** Whether a wait found its subscription in place or created it. */
export type Subscription = "existing" | "created";

export type EventWaitResult =
  | {
      ok: true;
      /** What to listen to, for an event of a service that Rome itself connects to. */
      source?: Omit<EventSource, "account">;
      /** With `source`: the conditions it does not hold to by itself. */
      filter?: EventFilterCondition[];
      subscription?: Subscription;
      warning?: string;
    }
  | { ok: false; error: string };

export interface EventSourcesDeps {
  /** The declared sources of every enabled app, read live on
   * each call so an install or disable takes effect without a restart. */
  listSources: () => DeclaredEventSource[];
  /** The account a wait on an event means, or why it means none
   * (connections/connection-layer/event-account.ts). */
  eventAccountFor?: (eventName: string, account?: string) => { account?: string; error?: string };
  /** Which event of Rome's own services an event's name and a filter mean. */
  meant?: ServiceEvents["meant"];
}

/**
 * Event sources that apps declare in app.yaml. Which services
 * they reach is never known here: it finds the source whose `events` glob
 * matches an event name, checks the filter names a subscription target
 * (`keys`), and has the source check or create the subscription.
 */
export class EventSources {
  /** Tail of each source's queue of subscribing calls, keyed by source. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: EventSourcesDeps) {}

  /** The source that declares `eventName`, if any. The first match wins. */
  sourceFor(eventName: string): DeclaredEventSource | undefined {
    const matches = this.deps.listSources().filter((s) => matchesSource(s.events, eventName));
    if (matches.length > 1) {
      log.warn("several apps declare one event; using the first", {
        eventName,
        appIds: matches.map((s) => s.appId),
      });
    }
    return matches[0];
  }

  /**
   * Make sure an event wait can fire. An event of a service that Rome itself
   * connects to answers the source to listen to. A declared event subscribes at the
   * provider (or confirms the subscription exists), and the wait fails when it
   * can't. An undeclared event is accepted. One named as a service's carries a
   * warning, and any other is an app's own.
   */
  async prepareWait(
    eventName: string,
    filter: EventFilterCondition[],
    run: RunEnsureAction,
    asked?: string,
  ): Promise<EventWaitResult> {
    const { error } = this.deps.eventAccountFor?.(eventName, asked) ?? {};
    if (error !== undefined) return { ok: false, error };
    const event = this.deps.meant?.({ eventName, filter }) ?? { eventName };
    if ("error" in event) return { ok: false, error: event.error };
    if (event.source) return { ok: true, source: event.source, filter: event.filter };
    if (event.lacks) return { ok: false, error: event.lacks };
    const source = this.sourceFor(eventName);
    if (!source) {
      if (!eventName.startsWith(SERVICE_EVENT_PREFIX)) return { ok: true };
      return {
        ok: true,
        warning:
          `Neither Rome nor an app declares "${eventName}". The wait is set, but the name may be ` +
          "wrong: check it with system:search_event_catalog. An event of an app connected through " +
          "Composio only arrives once connector:connector_event_subscribe subscribed to it.",
      };
    }
    // One subscribing call per source at a time: a provider subscription is
    // often a read-modify-write of shared state (one webhook per repo), and
    // two at once can drop each other's event.
    const result = await this.serialized(`${source.appId}:${source.ensureAction}`, () =>
      this.ensure(source, eventName, filter, run),
    );
    if (!result.ok) return result;
    return { ok: true, subscription: result.subscription as Subscription };
  }

  private serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(key) ?? Promise.resolve()).then(task);
    const tail = next.catch(() => undefined);
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return next;
  }

  private async ensure(
    source: DeclaredEventSource,
    eventName: string,
    filter: EventFilterCondition[],
    run: RunEnsureAction,
  ): Promise<{ ok: true; subscription: string } | { ok: false; error: string }> {
    const missing = missingKeys(source.keys, filter);
    if (missing) return { ok: false, error: `${eventName} needs ${missing}` };

    const expected = ["existing", "created"];
    // The manifest names the declaring app's own action, by its local name or
    // its full ID.
    const ensureAction = source.ensureAction.includes(":")
      ? source.ensureAction
      : `${source.appId}:${source.ensureAction}`;
    try {
      const result = await run(ensureAction, { eventName, filter, dryRun: false });
      if (result.status === "error") {
        return { ok: false, error: result.error ?? `${ensureAction} failed` };
      }
      const subscription = (result.data as { subscription?: unknown } | undefined)?.subscription;
      if (result.status !== "ok" || typeof subscription !== "string") {
        return { ok: false, error: `${ensureAction} returned no subscription state` };
      }
      if (!expected.includes(subscription)) {
        return {
          ok: false,
          error: `${ensureAction} returned subscription "${subscription}", expected ${expected.join(" or ")}`,
        };
      }
      return { ok: true, subscription };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn("ensure action failed", { eventName, action: ensureAction, error: message });
      return { ok: false, error: `${ensureAction} failed: ${message}` };
    }
  }
}

/** Null when `filter` covers every field of one key set (or there are no
 * keys), else a readable description of what to add. */
function missingKeys(keys: string[][], filter: EventFilterCondition[]): string | null {
  if (keys.length === 0) return null;
  const fields = new Set(filter.map((c) => c.field));
  if (keys.some((set) => set.every((field) => fields.has(field)))) return null;
  return `a filter on ${keys.map((set) => set.join(" and ")).join(" or ")}`;
}
