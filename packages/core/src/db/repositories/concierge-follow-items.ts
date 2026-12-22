import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or } from "drizzle-orm";
import type { DrizzleDb, SqliteExec } from "../index.js";
import { conciergeFollowInbox, conciergeFollowItems } from "../schema.js";

export type ConciergeFollowItemRow = typeof conciergeFollowItems.$inferSelect;
export type FollowItemDecision = ConciergeFollowItemRow["decision"];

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
   * Ends the wait of `rows` and stores what triage kept of them, all or
   * nothing. Answers the stored items.
   */
  settle(rows: InboxRow[], kept: FollowItemInput[], at: Date): ConciergeFollowItemRow[] {
    return this.db.transaction((tx) => {
      tx.update(conciergeFollowInbox)
        .set({ triagedAt: at, event: null })
        .where(
          inArray(
            conciergeFollowInbox.seq,
            rows.map((row) => row.seq),
          ),
        )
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

  /**
   * The mail a brief can still tell, the items of `eventIds` when given:
   * the oldest 100 important items, so none waits forever behind newer mail,
   * and the newest 100 of all. Ordinary mail never takes the oldest places.
   */
  async briefItems(owner: string, eventIds?: string[]): Promise<ConciergeFollowItemRow[]> {
    if (eventIds?.length === 0) return [];
    const untold = and(
      eq(conciergeFollowItems.ownerKey, owner),
      isNull(conciergeFollowItems.digestedAt),
      eventIds ? inArray(conciergeFollowItems.eventId, eventIds) : undefined,
    );
    const important = await this.db
      .select()
      .from(conciergeFollowItems)
      .where(and(untold, eq(conciergeFollowItems.decision, "important")))
      .orderBy(asc(conciergeFollowItems.createdAt), asc(conciergeFollowItems.id))
      .limit(100);
    const recent = await this.db
      .select()
      .from(conciergeFollowItems)
      .where(untold)
      .orderBy(desc(conciergeFollowItems.createdAt), desc(conciergeFollowItems.id))
      .limit(100);
    return [...new Map([...important, ...recent].map((row) => [row.id, row])).values()];
  }

  /**
   * Delivered important facts remain evidence, never a newly selectable mail
   * item. Ordinary mail is no evidence, and would crowd them out of the limit.
   */
  async deliveredEvidence(owner: string, since: Date): Promise<ConciergeFollowItemRow[]> {
    return this.db
      .select()
      .from(conciergeFollowItems)
      .where(
        and(
          eq(conciergeFollowItems.ownerKey, owner),
          eq(conciergeFollowItems.decision, "important"),
          isNotNull(conciergeFollowItems.digestedAt),
          gte(conciergeFollowItems.createdAt, since),
        ),
      )
      .orderBy(desc(conciergeFollowItems.createdAt))
      .limit(60);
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

  /** Mail a brief told, or ordinary mail a scheduled brief saw and left out. */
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
