import { and, eq, gt, notExists, notInArray, sql } from "drizzle-orm";
import type { DrizzleDb } from "../index.js";
import { eventDeliveries as owed, events } from "../schema.js";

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
    const prefix = "core:mail:";
    return this.db
      .selectDistinct({ name: owed.subscription })
      .from(owed)
      .where(sql`${owed.subscription} GLOB 'core:mail:*'`)
      .all()
      .map((row) => row.name.slice(prefix.length));
  }

  pending(name: string, running: number[], limit: number, after?: { at: Date; seq: number }) {
    return this.db
      .select({ seq: owed.seq, at: owed.nextAttemptAt, attempts: owed.attempts })
      .from(owed)
      .where(
        and(
          eq(owed.subscription, name),
          after
            ? sql`(${owed.nextAttemptAt}, ${owed.seq}) > (${after.at.getTime()}, ${after.seq})`
            : undefined,
          running.length ? notInArray(owed.seq, running) : undefined,
        ),
      )
      .orderBy(owed.nextAttemptAt, owed.seq)
      .limit(limit)
      .all();
  }

  // Only an accelerator for a large backlog. The durable rows remain in
  // event_deliveries and are discovered again on restart.
  beginOverflow(name: string) {
    this.db.run(sql`CREATE TEMP TABLE IF NOT EXISTS event_overflow (
      subscription TEXT NOT NULL, bucket INTEGER NOT NULL, seq INTEGER NOT NULL, attempts INTEGER NOT NULL,
      PRIMARY KEY(subscription,bucket,seq)
    ) WITHOUT ROWID`);
    this.db.run(sql`DELETE FROM temp.event_overflow WHERE subscription=${name}`);
  }

  spill(name: string, bucket: number, seq: number, attempts: number) {
    this.db.run(sql`INSERT INTO temp.event_overflow VALUES(${name},${bucket},${seq},${attempts})`);
  }

  refill(name: string, bucket: number, limit: number) {
    return this.db.all<{ seq: number; attempts: number }>(sql`
      DELETE FROM temp.event_overflow WHERE subscription=${name} AND bucket=${bucket} AND seq IN (
        SELECT seq FROM temp.event_overflow WHERE subscription=${name} AND bucket=${bucket}
        ORDER BY seq LIMIT ${limit}
      ) RETURNING seq,attempts`);
  }

  event(seq: number) {
    return this.db.select().from(events).where(eq(events.seq, seq)).get();
  }

  /** Retry a busy database asynchronously so lock waits never stack up
   * across concurrent answers. BEGIN IMMEDIATE takes the
   * write lock before the final deadline check. No await may split this scope. */
  private writeAnswer(
    deadline: number,
    write: (tx: Pick<DrizzleDb, "update" | "delete" | "select">) => void,
  ) {
    const previous = this.db.get<{ timeout: number }>(sql`PRAGMA busy_timeout`).timeout;
    try {
      this.db.get(sql`PRAGMA busy_timeout = 0`);
      this.db.transaction(
        (tx) => {
          if (performance.now() < deadline) write(tx);
        },
        { behavior: "immediate" },
      );
    } finally {
      this.db.get(sql.raw(`PRAGMA busy_timeout = ${previous}`));
    }
  }

  finish(name: string, seq: number, deadline: number) {
    this.writeAnswer(deadline, (tx) => {
      if (!tx.delete(owed).where(matches(name, seq)).run().changes) return;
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
    deadline: number,
  ) {
    this.writeAnswer(deadline, (tx) => {
      tx.update(owed).set({ attempts, nextAttemptAt, lastError }).where(matches(name, seq)).run();
    });
  }

  dueNow(name: string, now: Date) {
    this.db
      .update(owed)
      .set({ nextAttemptAt: now })
      .where(and(eq(owed.subscription, name), gt(owed.nextAttemptAt, now)))
      .run();
  }
}
