import { randomUUID } from "node:crypto";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  not,
  exists,
  sql,
  notInArray,
} from "drizzle-orm";
import type { DrizzleDb } from "../index.js";
import { conciergeBriefRuns, conciergeTold, conciergeFollowItems } from "../schema.js";
import {
  briefFactKey,
  publicationFingerprint,
  type BriefDraftItem,
} from "../../concierge/brief.js";

type BriefRun = typeof conciergeBriefRuns.$inferSelect;
type Told = typeof conciergeTold.$inferInsert;
export type BriefLease = Pick<BriefRun, "id" | "ownerKey" | "leaseToken">;
const LEASE_MS = 30 * 60_000;

export class ConciergeBriefsRepository {
  constructor(private db: DrizzleDb) {}

  /** One worker owns a run until its lease ends. A settled slot cannot send twice. */
  async reserve(
    input: { runKey: string; owner: string; slot: BriefRun["slot"]; localDate: string },
    at: Date,
  ): Promise<BriefRun | null> {
    const leaseToken = randomUUID();
    const leaseUntil = new Date(at.getTime() + LEASE_MS);
    const added = await this.db
      .insert(conciergeBriefRuns)
      .values({
        id: randomUUID(),
        runKey: input.runKey,
        ownerKey: input.owner,
        slot: input.slot,
        localDate: input.localDate,
        phase: "collecting",
        leaseToken,
        leaseUntil,
        createdAt: at,
        updatedAt: at,
      })
      .onConflictDoNothing({ target: conciergeBriefRuns.runKey })
      .returning();
    if (added[0]) return added[0];
    const resumed = await this.db
      .update(conciergeBriefRuns)
      .set({ leaseToken, leaseUntil, updatedAt: at })
      .where(
        and(
          eq(conciergeBriefRuns.runKey, input.runKey),
          eq(conciergeBriefRuns.ownerKey, input.owner),
          inArray(conciergeBriefRuns.phase, ["collecting", "draft", "failed"]),
          or(eq(conciergeBriefRuns.phase, "failed"), lt(conciergeBriefRuns.leaseUntil, at)),
        ),
      )
      .returning();
    return resumed[0] ?? null;
  }

  async pending(owner: string): Promise<BriefRun[]> {
    return this.db
      .select()
      .from(conciergeBriefRuns)
      .where(
        and(
          eq(conciergeBriefRuns.ownerKey, owner),
          inArray(conciergeBriefRuns.phase, ["draft", "failed"]),
          isNotNull(conciergeBriefRuns.draft),
          isNotNull(conciergeBriefRuns.messageId),
        ),
      )
      .orderBy(asc(conciergeBriefRuns.createdAt))
      .limit(100);
  }

  /** An unsent local draft is superseded; its stale worker cannot publish it later. */
  async cancelDraft(lease: BriefLease, at: Date): Promise<boolean> {
    const rows = await this.db
      .update(conciergeBriefRuns)
      .set({
        phase: "failed",
        draft: null,
        messageId: null,
        chatId: null,
        leaseToken: randomUUID(),
        leaseUntil: at,
        updatedAt: at,
      })
      .where(and(this.owns(lease), inArray(conciergeBriefRuns.phase, ["draft", "failed"])))
      .returning({ id: conciergeBriefRuns.id });
    return rows.length === 1;
  }

  async settled(runKey: string, owner: string): Promise<boolean> {
    const rows = await this.db
      .select({ phase: conciergeBriefRuns.phase })
      .from(conciergeBriefRuns)
      .where(and(eq(conciergeBriefRuns.runKey, runKey), eq(conciergeBriefRuns.ownerKey, owner)))
      .limit(1);
    return rows[0]?.phase === "published" || rows[0]?.phase === "empty";
  }

  /** When the owner's latest settled run of `slot` started, or null when none is kept. */
  async lastSettledStart(owner: string, slot: BriefRun["slot"]): Promise<Date | null> {
    const rows = await this.db
      .select({ createdAt: conciergeBriefRuns.createdAt })
      .from(conciergeBriefRuns)
      .where(
        and(
          eq(conciergeBriefRuns.ownerKey, owner),
          eq(conciergeBriefRuns.slot, slot),
          inArray(conciergeBriefRuns.phase, ["published", "empty"]),
        ),
      )
      .orderBy(desc(conciergeBriefRuns.createdAt))
      .limit(1);
    return rows[0]?.createdAt ?? null;
  }

  private owns(lease: BriefLease) {
    return and(
      eq(conciergeBriefRuns.id, lease.id),
      eq(conciergeBriefRuns.ownerKey, lease.ownerKey),
      eq(conciergeBriefRuns.leaseToken, lease.leaseToken),
    );
  }

  async stage(
    lease: BriefLease,
    draft: BriefDraftItem[],
    chatId: string,
    messageId: string,
    at: Date,
  ): Promise<boolean> {
    const rows = await this.db
      .update(conciergeBriefRuns)
      .set({ draft, chatId, messageId, phase: draft.length ? "draft" : "empty", updatedAt: at })
      .where(
        and(this.owns(lease), inArray(conciergeBriefRuns.phase, ["collecting", "failed", "draft"])),
      )
      .returning({ id: conciergeBriefRuns.id });
    return rows.length === 1;
  }

  /** Commits only a message the publisher confirmed, not everything the model considered. */
  async published(lease: BriefLease, via: Told["via"], at: Date): Promise<boolean> {
    return this.db.transaction((tx) => {
      const run = tx
        .select()
        .from(conciergeBriefRuns)
        .where(and(this.owns(lease), eq(conciergeBriefRuns.phase, "draft")))
        .get();
      if (!run?.chatId || !run.messageId || !run.draft?.length) return false;
      tx.insert(conciergeTold)
        .values(
          run.draft.map((item) => ({
            id: randomUUID(),
            ownerKey: run.ownerKey,
            topicKey: item.id,
            fingerprint: publicationFingerprint(item),
            via,
            chatId: run.chatId as string,
            messageId: run.messageId as string,
            toldAt: at,
          })),
        )
        .onConflictDoNothing()
        .run();
      tx.update(conciergeBriefRuns)
        .set({ phase: "published", updatedAt: at })
        .where(this.owns(lease))
        .run();
      return true;
    });
  }

  async failed(lease: BriefLease, at: Date): Promise<void> {
    await this.db
      .update(conciergeBriefRuns)
      .set({ phase: "failed", updatedAt: at })
      .where(and(this.owns(lease), inArray(conciergeBriefRuns.phase, ["collecting", "draft"])))
      .run();
  }

  async told(owner: string, since: Date): Promise<Set<string>> {
    const rows = await this.db
      .select()
      .from(conciergeTold)
      .where(and(eq(conciergeTold.ownerKey, owner), gte(conciergeTold.toldAt, since)));
    return new Set(
      rows.map((row) => briefFactKey({ id: row.topicKey, fingerprint: row.fingerprint })),
    );
  }

  /** Topic-indexed lookup, independent of the size of the historical ledger. */
  async toldFor(owner: string, topics: readonly string[]): Promise<Set<string>> {
    const result = new Set<string>();
    const unique = [...new Set(topics)];
    for (let offset = 0; offset < unique.length; offset += 200) {
      const rows = await this.db
        .select({ topicKey: conciergeTold.topicKey, fingerprint: conciergeTold.fingerprint })
        .from(conciergeTold)
        .where(
          and(
            eq(conciergeTold.ownerKey, owner),
            inArray(conciergeTold.topicKey, unique.slice(offset, offset + 200)),
          ),
        );
      for (const row of rows)
        result.add(briefFactKey({ id: row.topicKey, fingerprint: row.fingerprint }));
    }
    return result;
  }

  /** Safe without a complete candidate pool: settled traces and mail with no retained source. */
  async maintenance(
    owner: string,
    before: Date,
    protectedTopics: readonly string[] = [],
  ): Promise<void> {
    await this.db
      .delete(conciergeBriefRuns)
      .where(
        and(
          eq(conciergeBriefRuns.ownerKey, owner),
          lt(conciergeBriefRuns.updatedAt, before),
          or(
            inArray(conciergeBriefRuns.phase, ["published", "empty"]),
            and(
              inArray(conciergeBriefRuns.phase, ["collecting", "failed"]),
              isNull(conciergeBriefRuns.draft),
            ),
          ),
        ),
      );
    const activeMail = this.db
      .select({ id: conciergeFollowItems.id })
      .from(conciergeFollowItems)
      .where(
        and(
          eq(conciergeFollowItems.ownerKey, owner),
          eq(conciergeTold.topicKey, sql`'mail:' || ${conciergeFollowItems.eventId}`),
        ),
      );
    await this.db
      .delete(conciergeTold)
      .where(
        and(
          eq(conciergeTold.ownerKey, owner),
          lt(conciergeTold.toldAt, before),
          sql`${conciergeTold.topicKey} LIKE 'mail:%'`,
          protectedTopics.length
            ? notInArray(conciergeTold.topicKey, [...new Set(protectedTopics)])
            : undefined,
          not(exists(activeMail)),
        ),
      );
  }

  /** Retains active source keys and uncertain outbox drafts, but not obsolete run traces. */
  async prune(owner: string, before: Date, activeTopics: readonly string[]): Promise<void> {
    await this.maintenance(owner, before, activeTopics);
    const activeMail = this.db
      .select({ id: conciergeFollowItems.id })
      .from(conciergeFollowItems)
      .where(
        and(
          eq(conciergeFollowItems.ownerKey, owner),
          eq(conciergeTold.topicKey, sql`'mail:' || ${conciergeFollowItems.eventId}`),
        ),
      );
    await this.db
      .delete(conciergeTold)
      .where(
        and(
          eq(conciergeTold.ownerKey, owner),
          lt(conciergeTold.toldAt, before),
          activeTopics.length
            ? notInArray(conciergeTold.topicKey, [...new Set(activeTopics)])
            : undefined,
          not(exists(activeMail)),
        ),
      );
  }
}
