import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, like, lt, ne, or } from "drizzle-orm";
import type { DrizzleDb, SqliteExec } from "../index.js";
import { conciergeFollowInbox, conciergeFollowItems, conciergeTold } from "../schema.js";

export type ConciergeFollowItemRow = typeof conciergeFollowItems.$inferSelect;
export type FollowItemDecision = ConciergeFollowItemRow["decision"];
/** What triage decides of an event. An ignored one is stored as no item. */
export type InboxDecision = NonNullable<(typeof conciergeFollowInbox.$inferSelect)["decision"]>;

export interface FollowItemInput {
  eventId: string;
  recordKey?: string | null;
  source: string;
  kind: string;
  target: string;
  decision: FollowItemDecision;
  reason: string;
  triageStatus?: ConciergeFollowItemRow["triageStatus"];
  line: string;
  url?: string | null;
  /** The Concierge chat its follow reports to. Null or absent is the guardian's main chat. */
  chatId?: string | null;
  /** Whose follow kept it. Absent is the guardian. */
  ownerKey?: string;
}

/** How the told ledger names an event of Following. */
const TOLD_PREFIX = "mail:";

/** An event waiting for triage. `event` is what was received, as JSON. */
export interface InboxRow {
  seq: number;
  ownerKey: string;
  eventId: string;
  event: Record<string, unknown>;
  receivedAt: Date;
}

/**
 * The events Following received, and those the Concierge's triage kept. An `important` one is owed to the
 * Concierge after its batch, and every one is owed to the next digest, whether
 * the Concierge told the guardian of it or not.
 */
export class ConciergeFollowItemsRepository {
  constructor(private db: DrizzleDb) {}

  /**
   * Keeps an event for `owner` until triage settles it. Committed on return.
   * Answers false, and keeps nothing, for an event they already received.
   */
  receive(owner: string, eventId: string, event: Record<string, unknown>, at: Date): boolean {
    return (
      this.db
        .insert(conciergeFollowInbox)
        .values({ ownerKey: owner, eventId, event, receivedAt: at })
        .onConflictDoNothing()
        .run().changes > 0
    );
  }

  /** Up to `limit` events waiting for triage, oldest first. */
  waiting(limit: number): InboxRow[] {
    return this.db
      .select()
      .from(conciergeFollowInbox)
      .where(isNull(conciergeFollowInbox.triagedAt))
      .orderBy(asc(conciergeFollowInbox.receivedAt), asc(conciergeFollowInbox.seq))
      .limit(limit)
      .all()
      .map((row) => ({ ...row, event: row.event ?? {} }));
  }

  /**
   * Ends the wait of `rows` with what triage decided of each event, and stores
   * what it kept of them, all or nothing. Answers the stored items.
   */
  settle(
    rows: InboxRow[],
    kept: FollowItemInput[],
    at: Date,
    decisions: ReadonlyMap<string, InboxDecision> = new Map(),
  ): ConciergeFollowItemRow[] {
    return this.db.transaction((tx) => {
      for (const { seq, eventId } of rows)
        tx.update(conciergeFollowInbox)
          .set({ triagedAt: at, event: null, decision: decisions.get(eventId) ?? null })
          .where(eq(conciergeFollowInbox.seq, seq))
          .run();
      return this.insert(tx, kept, at);
    });
  }

  /** Forgets the events triaged before `before`: one that comes again after that is new. */
  forgetTriaged(before: Date): void {
    this.db.delete(conciergeFollowInbox).where(lt(conciergeFollowInbox.triagedAt, before)).run();
  }

  /** Stores the items; an event already stored is kept as it was. Answers the stored ones. */
  async add(items: FollowItemInput[], at: Date): Promise<ConciergeFollowItemRow[]> {
    return this.insert(this.db, items, at);
  }

  private insert(db: SqliteExec, items: FollowItemInput[], at: Date): ConciergeFollowItemRow[] {
    if (items.length === 0) return [];
    return db
      .insert(conciergeFollowItems)
      .values(
        items.map((item) => ({
          id: randomUUID(),
          eventId: item.eventId,
          recordKey: item.recordKey ?? null,
          source: item.source,
          kind: item.kind,
          target: item.target,
          decision: item.decision,
          reason: item.reason,
          triageStatus: item.triageStatus ?? "unknown",
          line: item.line,
          url: item.url ?? null,
          chatId: item.chatId ?? null,
          ownerKey: item.ownerKey ?? "guardian",
          createdAt: at,
        })),
      )
      .onConflictDoNothing({
        target: [conciergeFollowItems.ownerKey, conciergeFollowItems.eventId],
      })
      .returning()
      .all();
  }

  /** The event ids among `eventIds` that are already stored for `owner`. */
  async known(eventIds: string[], owner = "guardian"): Promise<Set<string>> {
    if (eventIds.length === 0) return new Set();
    const rows = await this.db
      .select({ eventId: conciergeFollowItems.eventId })
      .from(conciergeFollowItems)
      .where(
        and(
          eq(conciergeFollowItems.ownerKey, owner),
          inArray(conciergeFollowItems.eventId, eventIds),
        ),
      );
    return new Set(rows.map((row) => row.eventId));
  }

  /** Important items the Concierge has not had yet, oldest first. */
  async owedToConcierge(): Promise<ConciergeFollowItemRow[]> {
    return this.db
      .select()
      .from(conciergeFollowItems)
      .where(
        and(eq(conciergeFollowItems.decision, "important"), isNull(conciergeFollowItems.offeredAt)),
      )
      .orderBy(asc(conciergeFollowItems.createdAt));
  }

  /** Every item of `owner` no digest has included yet, important or not, oldest first. */
  async owedToDigest(owner = "guardian"): Promise<ConciergeFollowItemRow[]> {
    return this.db
      .select()
      .from(conciergeFollowItems)
      .where(and(isNull(conciergeFollowItems.digestedAt), eq(conciergeFollowItems.ownerKey, owner)))
      .orderBy(asc(conciergeFollowItems.createdAt));
  }

  /** The items of `eventIds` that were not delivered yet, for an immediate brief of them. */
  async undelivered(owner: string, eventIds: string[]): Promise<ConciergeFollowItemRow[]> {
    if (eventIds.length === 0) return [];
    return this.db
      .select()
      .from(conciergeFollowItems)
      .where(
        and(
          eq(conciergeFollowItems.ownerKey, owner),
          isNull(conciergeFollowItems.digestedAt),
          inArray(conciergeFollowItems.eventId, eventIds),
        ),
      )
      .orderBy(asc(conciergeFollowItems.createdAt), asc(conciergeFollowItems.id));
  }

  /** Those of `eventIds` that `owner` was told, or that triage ignored for them. */
  async marked(owner: string, eventIds: readonly string[]): Promise<Set<string>> {
    const marked = new Set<string>();
    for (let start = 0; start < eventIds.length; start += 200) {
      const ids = eventIds.slice(start, start + 200);
      const told = await this.db
        .select({ topic: conciergeTold.topicKey })
        .from(conciergeTold)
        .where(
          and(
            eq(conciergeTold.ownerKey, owner),
            inArray(
              conciergeTold.topicKey,
              ids.map((id) => TOLD_PREFIX + id),
            ),
          ),
        );
      const ignored = await this.db
        .select({ id: conciergeFollowInbox.eventId })
        .from(conciergeFollowInbox)
        .where(
          and(
            eq(conciergeFollowInbox.ownerKey, owner),
            eq(conciergeFollowInbox.decision, "ignore"),
            inArray(conciergeFollowInbox.eventId, ids),
          ),
        );
      // Told by a digest, or in a chat on a connection, which the ledger does not keep.
      const delivered = await this.db
        .select({ id: conciergeFollowItems.eventId })
        .from(conciergeFollowItems)
        .where(
          and(
            eq(conciergeFollowItems.ownerKey, owner),
            isNotNull(conciergeFollowItems.digestedAt),
            inArray(conciergeFollowItems.eventId, ids),
          ),
        );
      for (const { topic } of told) marked.add(topic.slice(TOLD_PREFIX.length));
      for (const { id } of [...ignored, ...delivered]) marked.add(id);
    }
    return marked;
  }

  /** The events `owner` was told since `since`, the newest `limit` of them. */
  async toldSince(owner: string, since: Date, limit: number): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ topic: conciergeTold.topicKey, at: conciergeTold.toldAt })
      .from(conciergeTold)
      .where(
        and(
          eq(conciergeTold.ownerKey, owner),
          like(conciergeTold.topicKey, `${TOLD_PREFIX}%`),
          gte(conciergeTold.toldAt, since),
        ),
      )
      .orderBy(desc(conciergeTold.toldAt))
      .limit(limit);
    return rows.map(({ topic }) => topic.slice(TOLD_PREFIX.length));
  }

  /** Stale ordinary/previously offered items expire; unoffered important items never age out. */
  async expireBriefItems(owner: string, before: Date): Promise<void> {
    await this.db
      .delete(conciergeFollowItems)
      .where(
        and(
          eq(conciergeFollowItems.ownerKey, owner),
          lt(conciergeFollowItems.createdAt, before),
          or(
            ne(conciergeFollowItems.decision, "important"),
            isNotNull(conciergeFollowItems.offeredAt),
          ),
        ),
      );
  }

  /** What a brief told, so that no alert or digest tells it again. */
  async settledEvents(owner: string, eventIds: string[], at: Date): Promise<void> {
    if (!eventIds.length) return;
    await this.db
      .update(conciergeFollowItems)
      .set({ digestedAt: at, offeredAt: at })
      .where(
        and(
          eq(conciergeFollowItems.ownerKey, owner),
          inArray(conciergeFollowItems.eventId, eventIds),
        ),
      );
  }

  /** The owners with an item no digest has included yet. */
  async ownersOwedToDigest(): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ ownerKey: conciergeFollowItems.ownerKey })
      .from(conciergeFollowItems)
      .where(isNull(conciergeFollowItems.digestedAt));
    return rows.map((row) => row.ownerKey);
  }

  /** Moves the items of Concierge chat `from` to its owner's main chat `to` (null for the guardian's). */
  async moveToMainChat(from: string, to: string | null = null): Promise<void> {
    await this.db
      .update(conciergeFollowItems)
      .set({ chatId: to })
      .where(eq(conciergeFollowItems.chatId, from));
  }

  /** Important items that went to the Concierge, or that the hourly cap skipped. */
  async markOffered(ids: string[], at: Date): Promise<void> {
    if (ids.length === 0) return;
    await this.db
      .update(conciergeFollowItems)
      .set({ offeredAt: at })
      .where(inArray(conciergeFollowItems.id, ids));
  }

  /** Items a digest included. */
  async markDigested(ids: string[], at: Date): Promise<void> {
    if (ids.length === 0) return;
    await this.db
      .update(conciergeFollowItems)
      .set({ digestedAt: at })
      .where(inArray(conciergeFollowItems.id, ids));
  }

  /**
   * Important items the Concierge had since `since`, newest first, so triage
   * knows what was already raised.
   */
  async recentImportant(
    since: Date,
    limit: number,
    owner = "guardian",
  ): Promise<ConciergeFollowItemRow[]> {
    return this.db
      .select()
      .from(conciergeFollowItems)
      .where(
        and(
          eq(conciergeFollowItems.ownerKey, owner),
          eq(conciergeFollowItems.decision, "important"),
          isNotNull(conciergeFollowItems.offeredAt),
          gte(conciergeFollowItems.createdAt, since),
        ),
      )
      .orderBy(desc(conciergeFollowItems.createdAt))
      .limit(limit);
  }

  /** Deletes digested items older than `before`. */
  async prune(before: Date): Promise<void> {
    await this.db
      .delete(conciergeFollowItems)
      .where(
        and(
          isNotNull(conciergeFollowItems.digestedAt),
          lt(conciergeFollowItems.digestedAt, before),
        ),
      );
  }
}
