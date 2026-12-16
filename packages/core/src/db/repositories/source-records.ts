import { and, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import type { DrizzleDb, SqliteExec } from "../index.js";
import { sourceRecords } from "../schema.js";

export type SourceRecord = typeof sourceRecords.$inferSelect;
export type SourceRecordInput = Omit<SourceRecord, "recordKey" | "collectedAt">;
export const SOURCE_RECORD_CAP = 50_000;

export function sourceRecordKey(connectionId: string, messageId: string): string {
  return JSON.stringify([connectionId, messageId]);
}

export interface SourceRecordsQuery {
  sources?: ("google" | "microsoft")[];
  since?: Date;
  until?: Date;
  threadId?: string;
  search?: string;
  addressedTo?: SourceRecord["addressedTo"];
  cursor?: string;
  limit?: number;
}

export class SourceRecordsRepository {
  constructor(private readonly db: DrizzleDb) {}

  put(input: SourceRecordInput, collectedAt = new Date()): SourceRecord | undefined {
    return this.db.transaction((tx) => {
      const row = tx
        .insert(sourceRecords)
        .values({
          ...input,
          recordKey: sourceRecordKey(input.connectionId, input.messageId),
          actorName: input.actorName.slice(0, 80),
          subject: input.subject.slice(0, 200),
          excerpt: input.excerpt.slice(0, 300),
          collectedAt,
        })
        .onConflictDoNothing()
        .returning()
        .get();
      if (row) {
        const excess = tx
          .select({ key: sourceRecords.recordKey, at: sourceRecords.occurredAt })
          .from(sourceRecords)
          .where(eq(sourceRecords.connectionId, input.connectionId))
          .orderBy(desc(sourceRecords.occurredAt), desc(sourceRecords.recordKey))
          .limit(1)
          .offset(SOURCE_RECORD_CAP)
          .get();
        if (excess) {
          tx.delete(sourceRecords)
            .where(
              and(
                eq(sourceRecords.connectionId, input.connectionId),
                or(
                  lt(sourceRecords.occurredAt, excess.at),
                  and(
                    eq(sourceRecords.occurredAt, excess.at),
                    lt(sourceRecords.recordKey, excess.key),
                  ),
                  eq(sourceRecords.recordKey, excess.key),
                ),
              ),
            )
            .run();
        }
      }
      return row;
    });
  }

  get(recordKey: string): SourceRecord | undefined {
    return this.db.select().from(sourceRecords).where(eq(sourceRecords.recordKey, recordKey)).get();
  }

  deleteConnection(connectionId: string, tx: SqliteExec = this.db): void {
    tx.delete(sourceRecords).where(eq(sourceRecords.connectionId, connectionId)).run();
  }

  query(input: SourceRecordsQuery = {}) {
    const limit = Math.max(1, Math.min(200, Math.floor(input.limit ?? 100)));
    let cursor: { at: number; key: string } | undefined;
    if (input.cursor) {
      const decoded: unknown = JSON.parse(Buffer.from(input.cursor, "base64url").toString());
      if (
        !decoded ||
        typeof decoded !== "object" ||
        typeof (decoded as { at?: unknown }).at !== "number" ||
        !Number.isFinite((decoded as { at: number }).at) ||
        typeof (decoded as { key?: unknown }).key !== "string"
      ) {
        throw new Error("Invalid source record cursor");
      }
      cursor = decoded as { at: number; key: string };
    }
    const search = input.search?.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const rows = this.db
      .select()
      .from(sourceRecords)
      .where(
        and(
          input.sources ? inArray(sourceRecords.source, input.sources) : undefined,
          input.since ? gte(sourceRecords.occurredAt, input.since) : undefined,
          input.until ? lt(sourceRecords.occurredAt, input.until) : undefined,
          input.threadId ? eq(sourceRecords.threadId, input.threadId) : undefined,
          input.addressedTo ? eq(sourceRecords.addressedTo, input.addressedTo) : undefined,
          search
            ? or(
                sql`instr(lower(${sourceRecords.subject}), ${search}) > 0`,
                sql`instr(lower(${sourceRecords.actorName}), ${search}) > 0`,
                sql`instr(lower(${sourceRecords.excerpt}), ${search}) > 0`,
              )
            : undefined,
          cursor
            ? or(
                lt(sourceRecords.occurredAt, new Date(cursor.at)),
                and(
                  eq(sourceRecords.occurredAt, new Date(cursor.at)),
                  lt(sourceRecords.recordKey, cursor.key),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(sourceRecords.occurredAt), desc(sourceRecords.recordKey))
      .limit(limit + 1)
      .all();
    const records = rows.slice(0, limit);
    const last = records.at(-1);
    return {
      records,
      cursor:
        rows.length > limit && last
          ? Buffer.from(
              JSON.stringify({
                at: last.occurredAt.getTime(),
                key: last.recordKey,
              }),
            ).toString("base64url")
          : null,
      trust: "untrusted" as const,
    };
  }
}
