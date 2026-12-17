// What a watch keeps: each event it watched, until the event is on the bus,
// and each service's signing secret and read positions. Both tables belong to
// Connections alone. Contract: docs/adrs/act-and-watch-live-in-core.md.

import { and, desc, eq, gte, isNull, sql } from "drizzle-orm";
import type { DrizzleDb } from "../../db/index.js";
import { watchedEvents, watchState } from "../../db/schema/system.js";

/**
 * Published events kept at least, newest first, for agents to look back on.
 * Any event recorded within {@link KEPT_MS} is kept too, so a repeat is
 * always seen. An event not yet on the bus is never dropped.
 */
export const WATCHED_EVENTS_KEPT = 500;

/** A recorded event older than this is never published: a routine fired for a day-old event does more harm than good. */
export const MAX_EVENT_AGE_MS = 24 * 60 * 60_000;

/**
 * How long every recorded event is kept: past the week a platform may repeat
 * a delivery (Pub/Sub retries for seven days), so a late repeat is still seen
 * as a repeat, or as expired, rather than as a new event.
 */
const KEPT_MS = 8 * 24 * 60 * 60_000;

/**
 * The bus source name of every watched event. It stays `connector`, the
 * name the Connector app published under, so a routine that matches on the
 * source keeps firing once its service moves into core.
 */
export const WATCHED_EVENT_SOURCE = "connector";

/** One watched event, as the platform gave it. */
export interface WatchedEvent {
  /** The platform's own id for the event, the same in every delivery of it. */
  eventId: string;
  /** The bus event's name, such as `provider:event:github.push`. */
  topic: string;
  payload: Record<string, unknown>;
}

/** A watched event as recorded, with when it first came. */
export interface RecordedEvent extends WatchedEvent {
  receivedAt: Date;
}

/**
 * Puts one event on Rome's event bus, synchronously: the event is on the bus
 * when it returns. Throws when it cannot. It answers `undefined`, so a
 * publisher that answers a promise does not fit.
 */
export type PublishEvent = (event: {
  name: string;
  source: string;
  payload: Record<string, unknown>;
}) => undefined;

/**
 * The events Rome's connections watched. An event is put on the bus at most
 * once after it is recorded, unless the process stops between the two; then
 * `publishOwed` puts it there at the next start.
 */
export class WatchedEvents {
  constructor(
    private readonly db: DrizzleDb,
    private readonly publish: PublishEvent,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Records the event and puts it on the bus. Answers `published` when this
   * call published it; `repeat` for an event already on the bus; `expired`
   * for an event first recorded more than a day ago and never published. An
   * owed event is published as it was first recorded. Throws when the bus
   * refuses, with the event recorded and owed: delivering it again retries.
   */
  deliver(event: WatchedEvent): "published" | "repeat" | "expired" {
    const at = this.now();
    this.db
      .insert(watchedEvents)
      .values({
        eventId: event.eventId,
        topic: event.topic,
        receivedAt: at,
        payloadJson: JSON.stringify(event.payload),
      })
      .onConflictDoNothing({ target: watchedEvents.eventId })
      .run();
    const row = this.db
      .select()
      .from(watchedEvents)
      .where(eq(watchedEvents.eventId, event.eventId))
      .get();
    if (!row) throw new Error(`watched event ${event.eventId} was not recorded`);
    if (row.publishedAt) return "repeat";
    if (this.expired(row.receivedAt)) return "expired";
    if (!this.publishRow(row)) return "repeat";
    this.prune();
    return "published";
  }

  /**
   * Puts each event recorded within a day but not on the bus there, oldest
   * first, checking its age again just before. Answers how many it published. An event the bus refuses stays
   * owed, the rest are still tried, and then it throws with every refusal.
   * Call it once routines listen on the bus: the bus drops an event nobody
   * listens for.
   */
  publishOwed(): number {
    const since = new Date(this.now().getTime() - MAX_EVENT_AGE_MS);
    const owed = this.db
      .select()
      .from(watchedEvents)
      .where(and(isNull(watchedEvents.publishedAt), gte(watchedEvents.receivedAt, since)))
      .orderBy(watchedEvents.receivedAt, sql`rowid`)
      .all();
    const refused: unknown[] = [];
    let published = 0;
    for (const row of owed) {
      if (this.expired(row.receivedAt)) continue;
      try {
        if (this.publishRow(row)) published += 1;
      } catch (error) {
        refused.push(error);
      }
    }
    this.prune();
    if (refused.length > 0) {
      throw new AggregateError(refused, `${refused.length} owed watched events not published`);
    }
    return published;
  }

  /** The newest events, newest first, of one topic or of all. */
  recent(options: { topic?: string; limit: number }): RecordedEvent[] {
    this.prune();
    const query = this.db.select().from(watchedEvents);
    const rows = (options.topic ? query.where(eq(watchedEvents.topic, options.topic)) : query)
      .orderBy(desc(watchedEvents.receivedAt), sql`rowid DESC`)
      .limit(options.limit)
      .all();
    return rows.map((row) => ({
      eventId: row.eventId,
      topic: row.topic,
      payload: JSON.parse(row.payloadJson) as Record<string, unknown>,
      receivedAt: row.receivedAt,
    }));
  }

  private expired(receivedAt: Date): boolean {
    return this.now().getTime() - receivedAt.getTime() > MAX_EVENT_AGE_MS;
  }

  /**
   * Marks the event published, then publishes it; undoes the mark if the bus
   * refuses. Marking first means a listener that delivers the same event
   * again, inside the publish, sees a repeat. Answers false when the event
   * was already marked.
   */
  private publishRow(row: typeof watchedEvents.$inferSelect): boolean {
    const claimed = this.db
      .update(watchedEvents)
      .set({ publishedAt: this.now() })
      .where(and(eq(watchedEvents.eventId, row.eventId), isNull(watchedEvents.publishedAt)))
      .run();
    if (claimed.changes === 0) return false;
    try {
      this.publish({
        name: row.topic,
        source: WATCHED_EVENT_SOURCE,
        payload: JSON.parse(row.payloadJson) as Record<string, unknown>,
      });
    } catch (error) {
      this.db
        .update(watchedEvents)
        .set({ publishedAt: null })
        .where(eq(watchedEvents.eventId, row.eventId))
        .run();
      throw error;
    }
    return true;
  }

  /**
   * Drops events recorded more than {@link KEPT_MS} ago: each unpublished
   * one, and each published one past the newest {@link WATCHED_EVENTS_KEPT}.
   */
  private prune(): void {
    const tooOld = this.now().getTime() - KEPT_MS;
    this.db.run(sql`
      DELETE FROM ${watchedEvents}
      WHERE ${watchedEvents.receivedAt} <= ${tooOld}
        AND (
          ${watchedEvents.publishedAt} IS NULL
          OR ${watchedEvents.eventId} NOT IN (
            SELECT ${watchedEvents.eventId} FROM ${watchedEvents}
            WHERE ${watchedEvents.publishedAt} IS NOT NULL
            ORDER BY ${watchedEvents.receivedAt} DESC, rowid DESC
            LIMIT ${WATCHED_EVENTS_KEPT}
          )
        )
    `);
  }
}

/** Each watched service's signing secret and read positions, by service and item. */
export class WatchState {
  constructor(private readonly db: DrizzleDb) {}

  get(service: string, item: string): string | null {
    const row = this.db
      .select({ value: watchState.value })
      .from(watchState)
      .where(and(eq(watchState.service, service), eq(watchState.item, item)))
      .get();
    return row?.value ?? null;
  }

  set(service: string, item: string, value: string): void {
    const updatedAt = new Date();
    this.db
      .insert(watchState)
      .values({ service, item, value, updatedAt })
      .onConflictDoUpdate({
        target: [watchState.service, watchState.item],
        set: { value, updatedAt },
      })
      .run();
  }

  delete(service: string, item: string): void {
    this.db
      .delete(watchState)
      .where(and(eq(watchState.service, service), eq(watchState.item, item)))
      .run();
  }
}
