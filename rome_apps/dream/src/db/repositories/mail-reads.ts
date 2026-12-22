import { and, eq, isNotNull, max, min } from "drizzle-orm";
import type { AppDbContext, DrizzleDb } from "@rome-os/app-runtime";
import { createAppDbSchema } from "../schema.js";

/** The run id for where a skipped dream would have started. It has no run, and
 *  no agent learns from it. */
export const SKIPPED_RUN = "skipped";

/** Where each dream started in each mailbox, and how far it read. */
export class MailReadsRepository {
  private readonly table;

  constructor(
    private readonly db: DrizzleDb,
    tablePrefix: string,
  ) {
    this.table = createAppDbSchema(tablePrefix).mailReads;
  }

  /** The run is about to read the mailbox from `since`. */
  began(runId: string, mailbox: string, since: Date): void {
    this.db.insert(this.table).values({ runId, mailbox, since }).onConflictDoNothing().run();
  }

  /** The run read the mailbox to its end. It counts for later dreams only once
   *  the run has learned from it. */
  read(runId: string, mailbox: string, { since, until }: { since: Date; until: Date }): void {
    this.db
      .insert(this.table)
      .values({ runId, mailbox, since, until })
      .onConflictDoUpdate({
        target: [this.table.runId, this.table.mailbox],
        set: { until },
      })
      .run();
  }

  /** The run's agent finished with the mail it read. */
  learned(runId: string): void {
    this.db
      .update(this.table)
      .set({ learnedAt: new Date() })
      .where(eq(this.table.runId, runId))
      .run();
  }

  /** Up to when dreams have learned from the mailbox. Before the first one
   *  did, where the earliest try started. Null when none tried. */
  resumeFrom(mailbox: string): Date | null {
    const { table } = this;
    const learned = this.db
      .select({ until: max(table.until) })
      .from(table)
      .where(and(eq(table.mailbox, mailbox), isNotNull(table.learnedAt)))
      .get();
    if (learned?.until) return learned.until;
    const tried = this.db
      .select({ since: min(table.since) })
      .from(table)
      .where(eq(table.mailbox, mailbox))
      .get();
    return tried?.since ?? null;
  }
}

export function createMailReadsRepository(ctx: AppDbContext): MailReadsRepository {
  return new MailReadsRepository(ctx.connection, ctx.tablePrefix);
}
