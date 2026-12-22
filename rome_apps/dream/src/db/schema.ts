import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Dream data model: one row per run of the `dream` or `dream:skill_review` action,
 * and one row per file change its agent made. Logical names only; the daemon
 * joins the `dream__` prefix.
 */
export function createAppDbSchema(tablePrefix: string = "dream") {
  const runs = sqliteTable(
    `${tablePrefix}__runs`,
    {
      id: text("id").primaryKey(),
      /** "dream" | "skill_review" */
      kind: text("kind").notNull(),
      /** "queued" | "running" | "completed" | "interrupted" | "failed" */
      status: text("status").notNull(),
      /** Hours of history a dream reviewed. Null for a skill review. */
      windowHours: integer("window_hours"),
      /** The webchat session a skill review read. Null for a dream. */
      reviewedSessionId: text("reviewed_session_id"),
      /** Snapshot of that session's name, so the run reads after a rename or delete. */
      reviewedSessionName: text("reviewed_session_name"),
      /** The agent's final message. */
      summary: text("summary"),
      error: text("error"),
      startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
      /** Refreshed while the owning action is alive. An active run whose
       *  heartbeat lapses is treated as abandoned. */
      heartbeatAt: integer("heartbeat_at", { mode: "timestamp_ms" }),
      finishedAt: integer("finished_at", { mode: "timestamp_ms" }),
    },
    (t) => [index(`${tablePrefix}__runs_started_idx`).on(t.startedAt)],
  );

  const runChanges = sqliteTable(
    `${tablePrefix}__run_changes`,
    {
      id: text("id").primaryKey(),
      runId: text("run_id").notNull(),
      /** Order within the run. */
      seq: integer("seq").notNull(),
      /** "write" | "edit" */
      op: text("op").notNull(),
      path: text("path").notNull(),
      content: text("content").notNull(),
      previous: text("previous"),
      truncated: integer("truncated", { mode: "boolean" }).notNull().default(false),
      createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    },
    (t) => [index(`${tablePrefix}__run_changes_run_idx`).on(t.runId, t.seq)],
  );

  const mailReads = sqliteTable(
    `${tablePrefix}__mail_reads`,
    {
      runId: text("run_id").notNull(),
      /** The mailbox's kind and address, which outlive its connection. */
      mailbox: text("mailbox").notNull(),
      /** The run reads mail received from here on. */
      since: integer("since", { mode: "timestamp_ms" }).notNull(),
      /** The run read all mail received before this. Null until it did. */
      until: integer("until", { mode: "timestamp_ms" }),
      /** Null until the run's agent finished with the mail. */
      learnedAt: integer("learned_at", { mode: "timestamp_ms" }),
    },
    (t) => [primaryKey({ columns: [t.runId, t.mailbox] })],
  );

  return { runs, runChanges, mailReads };
}

const defaultSchema = createAppDbSchema();

export const runs = defaultSchema.runs;
export const runChanges = defaultSchema.runChanges;
export const mailReads = defaultSchema.mailReads;
