import type {
  EventCatalogEntry,
  EventCatalogReader,
  EventCatalogSearchOptions,
  EventCatalogSearchResult,
  EventPublisher,
} from "@rome-os/app-runtime";
import { createLogger } from "../logger.js";
import { inferPayloadSchema, searchCatalogEntries, type EventCatalog } from "../event-catalog.js";
import { matchToFilter, type EventSources, type RunEnsureAction } from "./event-sources.js";
import type { Events } from "./events.js";
import type { BusEvent } from "./deliveries.js";

const log = createLogger("event-service");

/**
 * The app-facing side of {@link Events}. An app, or a part of Rome, publishes
 * by name; an event given no id is new each time. The catalog
 * keeps the data shape each topic was seen with, for routine creation to
 * find. An action receives it (in the main process) or an
 * {@link EventPublisher}/{@link EventCatalogReader} proxy (in a worker) and
 * cannot tell the difference.
 */
export class EventService implements EventPublisher, EventCatalogReader {
  constructor(
    private readonly events: Events,
    private readonly catalog: EventCatalog,
    /** Types apps declare in app.yaml, merged into search results, and the
     * action runner a `match` search probes them with. */
    private readonly declared?: { sources: EventSources; run: RunEnsureAction },
    /** Core mail, which still keeps its own rows until it subscribes to
     * Events: the event is stored for it before Events keeps it. */
    private readonly deliveries?: { accept(event: BusEvent): void },
  ) {}

  async publish(event: {
    name: string;
    source: string;
    payload?: Record<string, unknown>;
    id?: string;
    orderingKey?: string;
  }): Promise<{ accepted: true }> {
    const payload = event.payload ?? {};
    // Stored for core mail first. When that fails the publish fails, Events
    // keeps nothing, and the producer publishes the event again.
    this.deliveries?.accept({
      name: event.name,
      source: event.source,
      payload,
      emittedAt: new Date().toISOString(),
    });
    this.events.publish(event.name, {
      ...(event.id !== undefined ? { id: event.id } : {}),
      ...(event.orderingKey !== undefined ? { orderingKey: event.orderingKey } : {}),
      publisher: event.source,
      data: payload,
    });
    // The data shape the topic was seen with, for routine creation to find.
    try {
      const payloadSchema = inferPayloadSchema(payload);
      this.catalog.register({
        eventType: event.name,
        appId: event.source,
        ...(payloadSchema ? { payloadSchema, schemaOrigin: "observed" as const } : {}),
      });
    } catch (err) {
      log.warn("event-catalog registration skipped", {
        eventType: event.name,
        appId: event.source,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return { accepted: true };
  }

  /** Observed and declared types together. An observed type keeps its
   * observed schema and gains the declaration's `subscribable` / `keys`. With
   * `match`, each subscribable result also reports `active`, asked of the
   * producer; without it no provider is called. */
  async search(
    query: string,
    limit: number,
    options: EventCatalogSearchOptions = {},
  ): Promise<EventCatalogSearchResult> {
    const seen = this.catalog.list();
    if (!this.declared) return searchCatalogEntries(seen, query, limit);
    const { sources, run } = this.declared;

    const merged = new Map<string, EventCatalogEntry>();
    for (const entry of seen) {
      const source = sources.sourceFor(entry.eventType);
      merged.set(
        entry.eventType,
        source ? { ...entry, subscribable: true, keys: source.keys } : { ...entry },
      );
    }
    for (const entry of sources.declaredEntries()) {
      if (!merged.has(entry.eventType)) merged.set(entry.eventType, entry);
    }
    const result = searchCatalogEntries([...merged.values()], query, limit);
    if (!options.match) return result;

    // One probe at a time: each runs an action, and `limit` bounds the count.
    // The first failure (not connected, no access to the target) would repeat
    // for every type, so it stops further probes.
    const filter = matchToFilter(options.match);
    let matchError: string | undefined;
    const entries: EventCatalogEntry[] = [];
    for (const entry of result.entries) {
      if (!entry.subscribable || matchError) {
        entries.push(entry);
        continue;
      }
      const probe = await sources.probe(entry.eventType, filter, run);
      if (probe.ok) {
        entries.push({ ...entry, active: probe.active });
        continue;
      }
      log.info("event source probe failed", {
        eventType: entry.eventType,
        error: probe.error,
      });
      matchError ??= probe.error;
      entries.push(entry);
    }
    return {
      entries,
      total: result.total,
      ...(matchError ? { matchError } : {}),
    };
  }
}
