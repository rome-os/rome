import { and, eq, notExists, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DrizzleDb } from "../index.js";
import { eventDeliveries as owed, events } from "../schema.js";

const earlier = alias(owed, "earlier");
const matches = (name: string, seq: number) => and(eq(owed.subscription, name), eq(owed.seq, seq));

export class EventDeliveriesRepository {
  constructor(private readonly db: DrizzleDb) {}

  topic(name: string) {
    return this.db
      .select({ topic: events.topic })
      .from(owed)
      .innerJoin(events, eq(events.seq, owed.seq))
      .where(eq(owed.subscription, name))
      .limit(1)
      .get()?.topic;
  }

  mailTopics() {
    return this.db
      .selectDistinct({ topic: events.topic })
      .from(owed)
      .innerJoin(events, eq(events.seq, owed.seq))
      .where(sql`${owed.subscription} = 'core:mail:' || ${events.topic}`)
      .all()
      .map((row) => row.topic);
  }

  /** A key waits for its first event even when a later one is already due.
   * SQL equality leaves events without a key independent. */
  heads(name: string, running: number[], limit: number) {
    return this.db
      .select({ seq: owed.seq, at: owed.nextAttemptAt, attempts: owed.attempts })
      .from(owed)
      .where(
        and(
          eq(owed.subscription, name),
          running.length ? notInArray(owed.seq, running) : undefined,
          notExists(
            this.db
              .select({ seq: earlier.seq })
              .from(earlier)
              .where(
                and(
                  eq(earlier.subscription, owed.subscription),
                  eq(earlier.orderingKey, owed.orderingKey),
                  sql`${earlier.seq} < ${owed.seq}`,
                ),
              ),
          ),
        ),
      )
      .orderBy(owed.nextAttemptAt, owed.seq)
      .limit(limit)
      .all();
  }

  event(seq: number) {
    return this.db.select().from(events).where(eq(events.seq, seq)).get();
  }

  finish(name: string, seq: number) {
    this.db.transaction((tx) => {
      tx.delete(owed).where(matches(name, seq)).run();
      tx.update(events)
        .set({ data: {} })
        .where(
          and(
            eq(events.seq, seq),
            notExists(tx.select({ seq: owed.seq }).from(owed).where(eq(owed.seq, seq))),
          ),
        )
        .run();
    });
  }

  retry(
    name: string,
    seq: number,
    attempts: number,
    nextAttemptAt: Date,
    lastError: string | null,
  ) {
    this.db
      .update(owed)
      .set({ attempts, nextAttemptAt, lastError })
      .where(matches(name, seq))
      .run();
  }

  dueNow(name: string, now: Date) {
    this.db.update(owed).set({ nextAttemptAt: now }).where(eq(owed.subscription, name)).run();
  }
}
