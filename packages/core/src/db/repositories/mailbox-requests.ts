import { asc, eq, sql } from "drizzle-orm";
import type { DrizzleDb } from "../index.js";
import { mailboxCursors, mailboxRequests } from "../schema.js";

export type StoredMailboxRequest = typeof mailboxRequests.$inferSelect;
export type NewMailboxRequest = Omit<typeof mailboxRequests.$inferInsert, "position">;

/** The requests this Rome fetched from its relay mailbox and still holds,
 *  and how far into each mailbox it has kept them. */
export class MailboxRequestsRepository {
  constructor(private readonly db: DrizzleDb) {}

  /** The highest seq of `mailboxId` kept or skipped, or 0. */
  cursor(mailboxId: string): number {
    return (
      this.db
        .select({ seq: mailboxCursors.seq })
        .from(mailboxCursors)
        .where(eq(mailboxCursors.mailboxId, mailboxId))
        .get()?.seq ?? 0
    );
  }

  /** Stores the request and moves the cursor to `seq` in one write. */
  keep(request: NewMailboxRequest, mailboxId: string, seq: number): void {
    this.db.transaction((tx) => {
      tx.insert(mailboxRequests).values(request).onConflictDoNothing().run();
      this.moveCursor(tx, mailboxId, seq);
    });
  }

  /** Moves the cursor past a request that was not kept. */
  skip(mailboxId: string, seq: number): void {
    this.moveCursor(this.db, mailboxId, seq);
  }

  count(): number {
    return this.db.select({ n: sql<number>`count(*)` }).from(mailboxRequests).get()?.n ?? 0;
  }

  countOn(orderKey: string): number {
    return (
      this.db
        .select({ n: sql<number>`count(*)` })
        .from(mailboxRequests)
        .where(eq(mailboxRequests.orderKey, orderKey))
        .get()?.n ?? 0
    );
  }

  /** The order keys that hold a request. */
  orderKeys(): string[] {
    return this.db
      .selectDistinct({ key: mailboxRequests.orderKey })
      .from(mailboxRequests)
      .all()
      .map((row) => row.key);
  }

  /** The oldest request of an order key. */
  head(orderKey: string): StoredMailboxRequest | undefined {
    return this.db
      .select()
      .from(mailboxRequests)
      .where(eq(mailboxRequests.orderKey, orderKey))
      .orderBy(asc(mailboxRequests.position))
      .limit(1)
      .get();
  }

  /** How many requests wait, per owner. */
  waitingByOwner(): { owner: string; waiting: number }[] {
    return this.db
      .select({ owner: mailboxRequests.owner, waiting: sql<number>`count(*)` })
      .from(mailboxRequests)
      .groupBy(mailboxRequests.owner)
      .all();
  }

  update(
    id: string,
    change: Pick<StoredMailboxRequest, "failures" | "waits" | "nextAttemptAt">,
  ): void {
    this.db.update(mailboxRequests).set(change).where(eq(mailboxRequests.id, id)).run();
  }

  remove(id: string): void {
    this.db.delete(mailboxRequests).where(eq(mailboxRequests.id, id)).run();
  }

  private moveCursor(target: Pick<DrizzleDb, "insert">, mailboxId: string, seq: number): void {
    target
      .insert(mailboxCursors)
      .values({ mailboxId, seq })
      .onConflictDoUpdate({
        target: mailboxCursors.mailboxId,
        set: { seq: sql`max(${mailboxCursors.seq}, excluded.seq)` },
      })
      .run();
  }
}
