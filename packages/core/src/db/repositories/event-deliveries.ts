import { and, eq, gt, inArray, notExists, notInArray, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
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

  /** Migration 0177 copies the legacy mailbox verbatim. SQLite has no SHA-256,
   * so finish the conversion before any subscription can receive new mail.
   * The two updates commit together and a restart can safely repeat the scan. */
  normalizeLegacyMailKeys() {
    const keys = this.db
      .selectDistinct({ subscription: owed.subscription, key: owed.orderingKey })
      .from(owed)
      .where(
        and(
          sql`${owed.subscription} GLOB 'core:mail:*'`,
          sql`length(cast(${owed.orderingKey} as blob)) > 200`,
        ),
      )
      .all();
    for (const { subscription, key } of keys) {
      if (!key || key.length <= 200) continue;
      const orderingKey = createHash("sha256").update(key).digest("hex");
      this.db.transaction((tx) => {
        const rows = and(eq(owed.subscription, subscription), eq(owed.orderingKey, key));
        tx.update(events)
          .set({ orderingKey })
          .where(inArray(events.seq, tx.select({ seq: owed.seq }).from(owed).where(rows)))
          .run();
        tx.update(owed).set({ orderingKey }).where(rows).run();
      });
    }
  }

  heads(name: string, running: number[], limit: number) {
    return this.db
      .select({ seq: owed.seq, at: owed.nextAttemptAt, attempts: owed.attempts })
      .from(owed)
      .where(
        and(
          eq(owed.subscription, name),
          eq(owed.isHead, true),
          running.length ? notInArray(owed.seq, running) : undefined,
        ),
      )
      .orderBy(owed.nextAttemptAt, owed.seq)
      .limit(limit)
      .all();
  }

  event(seq: number) {
    return this.db.select().from(events).where(eq(events.seq, seq)).get();
  }

  /** During shutdown, retry a busy database asynchronously so a synchronous
   * lock wait cannot consume the remaining time. BEGIN IMMEDIATE takes the
   * write lock before the final deadline check. No await may split this scope. */
  private writeAnswer(
    deadline: number,
    write: (tx: Pick<DrizzleDb, "update" | "delete" | "select">) => void,
  ) {
    if (!Number.isFinite(deadline)) return this.db.transaction(write, { behavior: "immediate" });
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
      const removed = tx
        .delete(owed)
        .where(matches(name, seq))
        .returning({ key: owed.orderingKey })
        .get();
      if (!removed) return;
      if (removed.key !== null) {
        const next = tx
          .select({ seq: owed.seq })
          .from(owed)
          .where(and(eq(owed.subscription, name), eq(owed.orderingKey, removed.key)))
          .orderBy(owed.seq)
          .limit(1)
          .get();
        if (next) tx.update(owed).set({ isHead: true }).where(matches(name, next.seq)).run();
      }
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
