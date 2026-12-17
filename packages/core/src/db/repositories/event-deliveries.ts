import { and, asc, eq, lte, min, sql } from "drizzle-orm";
import type { DrizzleDb } from "../index.js";
import { eventDeliveries } from "../schema.js";

export type EventDeliveryRow = typeof eventDeliveries.$inferSelect;
export type EventDeliveryInput = Omit<EventDeliveryRow, "attempts" | "lastError">;

/**
 * Events owed to a consumer until it answers. Every call is synchronous, so
 * `insertAll` runs inside the publish that hands the event over.
 */
export class EventDeliveriesRepository {
  constructor(private readonly db: DrizzleDb) {}

  /** Stores every row in one transaction; a row a consumer already owes stays as it is. */
  insertAll(rows: EventDeliveryInput[]): void {
    if (rows.length === 0) return;
    this.db.transaction((tx) => {
      for (const row of rows) tx.insert(eventDeliveries).values(row).onConflictDoNothing().run();
    });
  }

  /** The oldest row of one consumer's key that is due at `now`. */
  nextDue(consumer: string, deliveryKey: string, now: Date): EventDeliveryRow | undefined {
    return this.db
      .select()
      .from(eventDeliveries)
      .where(
        and(
          eq(eventDeliveries.consumer, consumer),
          eq(eventDeliveries.deliveryKey, deliveryKey),
          lte(eventDeliveries.nextAttemptAt, now),
        ),
      )
      .orderBy(asc(eventDeliveries.createdAt), asc(eventDeliveries.eventId))
      .limit(1)
      .get();
  }

  /** When the next row of one consumer's key is due, or null when it owes none. */
  nextAttemptAt(consumer: string, deliveryKey: string): Date | null {
    const row = this.db
      .select({ at: min(eventDeliveries.nextAttemptAt) })
      .from(eventDeliveries)
      .where(
        and(eq(eventDeliveries.consumer, consumer), eq(eventDeliveries.deliveryKey, deliveryKey)),
      )
      .get();
    return row?.at ?? null;
  }

  /** Every consumer and key that owes at least one row. */
  keys(): { consumer: string; deliveryKey: string }[] {
    return this.db
      .selectDistinct({
        consumer: eventDeliveries.consumer,
        deliveryKey: eventDeliveries.deliveryKey,
      })
      .from(eventDeliveries)
      .all();
  }

  delete(consumer: string, eventId: string): void {
    this.db
      .delete(eventDeliveries)
      .where(and(eq(eventDeliveries.consumer, consumer), eq(eventDeliveries.eventId, eventId)))
      .run();
  }

  retryAt(
    consumer: string,
    eventId: string,
    change: { attempts: number; nextAttemptAt: Date; lastError: string | null },
  ): void {
    this.db
      .update(eventDeliveries)
      .set(change)
      .where(and(eq(eventDeliveries.consumer, consumer), eq(eventDeliveries.eventId, eventId)))
      .run();
  }

  /** Holds every row of one consumer's key due before `until` until then. */
  postpone(consumer: string, deliveryKey: string, until: Date): void {
    this.db
      .update(eventDeliveries)
      .set({ nextAttemptAt: until })
      .where(
        and(
          eq(eventDeliveries.consumer, consumer),
          eq(eventDeliveries.deliveryKey, deliveryKey),
          sql`${eventDeliveries.nextAttemptAt} < ${until.getTime()}`,
        ),
      )
      .run();
  }

  /** Makes every row of a consumer due at `now`, such as once its connection works again. */
  dueNow(consumer: string, now: Date): void {
    this.db
      .update(eventDeliveries)
      .set({ nextAttemptAt: now })
      .where(
        and(
          eq(eventDeliveries.consumer, consumer),
          sql`${eventDeliveries.nextAttemptAt} > ${now.getTime()}`,
        ),
      )
      .run();
  }
}
