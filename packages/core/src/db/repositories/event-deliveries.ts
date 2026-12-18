import { and, desc, eq, gt, notExists, notInArray, sql } from "drizzle-orm";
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

  latestSeq() {
    return (
      this.db.select({ seq: events.seq }).from(events).orderBy(desc(events.seq)).limit(1).get()
        ?.seq ?? 0
    );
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
