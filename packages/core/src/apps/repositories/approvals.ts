import { approvedEntrySequence, hashArgs } from "../actions/replay.js";
import { and, eq, or, desc, gte, inArray, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { approvals } from "../../db/schema.js";
import type { DrizzleDb } from "../../db/index.js";
import { APPROVAL_TYPES, type ApprovalStatus, type ApprovalType } from "@rome/api-types/approvals";

type StoredApproval = typeof approvals.$inferSelect;
/** An approval as read: its row, with the chat its payload names (`threadIdOf`). */
export type ApprovalRow = StoredApproval & { threadId: string | null };

/** The chat an approval's payload says it was asked in, as an index on payload reads it. */
const approvalThread = sql<
  string | null
>`json_extract(${approvals.payload}, '$.channelContext.threadId')`;

function read(row: StoredApproval): ApprovalRow {
  return { ...row, threadId: threadIdOf(row.payload) };
}
type ResolveAction = "approve" | "reject";

export type ResolvePendingResult =
  | { outcome: "resolved"; approval: ApprovalRow }
  | { outcome: "not_found" }
  | { outcome: "already_resolved"; approval: ApprovalRow };

/**
 * How long an approval holds the session it would resume: a pending one from
 * when it was asked for, an executing one from when it was approved. Past
 * it, a reset may replace the session, and the approval, once answered,
 * resumes the chat's current session with the continuation notice.
 */
export const APPROVAL_HOLDS_SESSION_MS = 24 * 60 * 60 * 1000;

export type RetryExecutionResult =
  | { outcome: "queued"; approval: ApprovalRow }
  | { outcome: "not_found" }
  | { outcome: "not_retryable"; approval: ApprovalRow };

function activeActionExecutionApproval() {
  return and(
    eq(approvals.type, "action_execution"),
    or(
      eq(approvals.status, "pending"),
      and(
        eq(approvals.status, "approved"),
        or(
          eq(approvals.executionState, "idle"),
          eq(approvals.executionState, "queued"),
          eq(approvals.executionState, "running"),
          eq(approvals.executionState, "failed"),
        ),
      ),
    ),
  );
}

/** An approval as {@link ApprovalsRepository.create} stored it. */
export interface CreatedApproval {
  id: string;
  type: ApprovalType;
  status: ApprovalStatus;
  description: string;
  payload: unknown;
  /** The chat it was asked in, from its payload's `channelContext.threadId`, or null. */
  threadId: string | null;
}

/** The chat an approval's payload says it was asked in, or null. */
export function threadIdOf(payload: unknown): string | null {
  const threadId = (payload as { channelContext?: { threadId?: unknown } } | null | undefined)
    ?.channelContext?.threadId;
  return typeof threadId === "string" ? threadId : null;
}

export type ApprovalCreatedListener = (approval: CreatedApproval) => void;
export type ApprovalResolvedListener = (approval: ApprovalRow) => void;
/** What changed: the decision, or the execution that follows an approval. */
export type ApprovalChange = "resolved" | "execution";
export type ApprovalChangedListener = (approval: ApprovalRow, change: ApprovalChange) => void;

export class ApprovalsRepository {
  private createdListeners = new Set<ApprovalCreatedListener>();
  private resolvedListeners = new Set<ApprovalResolvedListener>();
  private changedListeners = new Set<ApprovalChangedListener>();

  constructor(private db: DrizzleDb) {}

  /**
   * Chat `threadId`'s approvals of `status`, newest first, found by the index
   * on the chat their payload names.
   */
  async listInThread(threadId: string, status?: ApprovalStatus): Promise<ApprovalRow[]> {
    const rows = await this.db
      .select()
      .from(approvals)
      .where(and(eq(approvalThread, threadId), status ? eq(approvals.status, status) : undefined))
      .orderBy(desc(approvals.createdAt), desc(approvals.id))
      .all();
    return rows.map(read);
  }

  async list(status?: ApprovalStatus): Promise<ApprovalRow[]> {
    const rows = await this.db
      .select()
      .from(approvals)
      .where(status ? eq(approvals.status, status) : undefined)
      .orderBy(desc(approvals.createdAt), desc(approvals.id))
      .all();
    return rows.map(read);
  }

  async create(data: {
    type: ApprovalType;
    requestedBy: string;
    description: string;
    payload?: unknown;
    status?: ApprovalStatus;
  }) {
    // An app compiled against an older SDK still reaches this method with an
    // arbitrary string. Reject it here rather than persist a record no resolver
    // recognises: the row would sit pending forever, and the guardian would have
    // no control that could clear it.
    if (!APPROVAL_TYPES.includes(data.type)) {
      throw new Error(
        `Unknown approval type "${data.type}" — expected one of ${APPROVAL_TYPES.join(", ")}`,
      );
    }
    const id = uuid();
    const now = new Date();
    const status = data.status ?? "pending";
    const threadId = threadIdOf(data.payload);
    await this.db.insert(approvals).values({
      id,
      type: data.type,
      status,
      requestedBy: data.requestedBy,
      description: data.description,
      payload: data.payload ?? null,
      executionState: "idle",
      createdAt: now,
      resolvedAt: null,
      resolvedBy: null,
    });
    // After the insert, so a listener that reads the row finds it.
    for (const listener of this.createdListeners) {
      listener({
        id,
        type: data.type,
        status,
        description: data.description,
        payload: data.payload ?? null,
        threadId,
      });
    }
    return id;
  }

  /** Tells `listener` about every approval created from now on. Returns the unsubscribe. */
  onCreated(listener: ApprovalCreatedListener): () => void {
    this.createdListeners.add(listener);
    return () => {
      this.createdListeners.delete(listener);
    };
  }

  /**
   * Tells `listener` about every pending approval approved or rejected from
   * now on, with the row as it was resolved. Returns the unsubscribe.
   */
  onResolved(listener: ApprovalResolvedListener): () => void {
    this.resolvedListeners.add(listener);
    return () => {
      this.resolvedListeners.delete(listener);
    };
  }

  /**
   * Tells `listener` about every change of an approval's status or execution
   * state from now on, with the row as written: a decision, an execution
   * that starts, ends or is queued again. Returns the unsubscribe.
   */
  onChanged(listener: ApprovalChangedListener): () => void {
    this.changedListeners.add(listener);
    return () => {
      this.changedListeners.delete(listener);
    };
  }

  private changed(rows: StoredApproval[], change: ApprovalChange): void {
    for (const row of rows) {
      const approval = read(row);
      for (const listener of this.changedListeners) listener(approval, change);
    }
  }

  /**
   * Whether an approval waits to resume runtime session `sessionId` in the
   * middle of a turn, as of `now`: one still pending that was asked for
   * within {@link APPROVAL_HOLDS_SESSION_MS}, or one approved within it and
   * queued or running. An older one holds nothing, so a request never
   * answered, or an execution a crash left running, cannot keep a chat on
   * one session for good. docs/concepts/sessions.md#continuity-key
   */
  async holdsSession(sessionId: string, now = new Date()): Promise<boolean> {
    const since = new Date(now.getTime() - APPROVAL_HOLDS_SESSION_MS);
    const rows = await this.db
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        and(
          sql`json_extract(${approvals.payload}, '$.sessionId') = ${sessionId}`,
          or(
            and(eq(approvals.status, "pending"), gte(approvals.createdAt, since)),
            and(
              inArray(approvals.executionState, ["queued", "running"]),
              // Timestamps are stored in seconds.
              sql`coalesce(${approvals.resolvedAt}, ${approvals.createdAt}) >= ${Math.floor(since.getTime() / 1000)}`,
            ),
          ),
        ),
      )
      .limit(1);
    return rows.length > 0;
  }

  async findPending(): Promise<ApprovalRow[]> {
    return (await this.db.select().from(approvals).where(eq(approvals.status, "pending"))).map(
      read,
    );
  }

  async findByType(type: ApprovalType): Promise<ApprovalRow[]> {
    return (await this.db.select().from(approvals).where(eq(approvals.type, type))).map(read);
  }

  async findById(id: string): Promise<ApprovalRow | null> {
    const rows = await this.db.select().from(approvals).where(eq(approvals.id, id));
    return rows[0] ? read(rows[0]) : null;
  }

  async resolvePending(
    id: string,
    action: ResolveAction,
    resolvedBy: string,
  ): Promise<ResolvePendingResult> {
    const existing = await this.findById(id);
    if (!existing) {
      return { outcome: "not_found" };
    }

    const nextStatus = action === "approve" ? "approved" : "rejected";
    const shouldQueueExecution = action === "approve" && existing.type === "action_execution";

    const updated = await this.db
      .update(approvals)
      .set({
        status: nextStatus,
        resolvedAt: new Date(),
        resolvedBy,
        executionState: shouldQueueExecution ? "queued" : (existing.executionState ?? "idle"),
        executionError: shouldQueueExecution ? null : existing.executionError,
      })
      .where(and(eq(approvals.id, id), eq(approvals.status, "pending")))
      .returning();

    if (updated.length === 0) {
      return {
        outcome: "already_resolved",
        approval: (await this.findById(id)) ?? existing,
      };
    }

    const resolved = read(updated[0]);
    for (const listener of this.resolvedListeners) listener(resolved);
    this.changed(updated, "resolved");
    return { outcome: "resolved", approval: resolved };
  }

  /** The action_execution card that owns journal entry `sequence` of a
   *  root, or only a card that can still produce its outcome when `activeOnly`. */
  async findCardForEntry(
    rootExecutionId: string,
    sequence: number,
    actionName: string,
    activeOnly = false,
  ): Promise<ApprovalRow | null> {
    const rows = await this.db
      .select()
      .from(approvals)
      .where(
        and(
          activeOnly ? activeActionExecutionApproval() : eq(approvals.type, "action_execution"),
          sql`json_extract(${approvals.payload}, '$.rootExecutionId') = ${rootExecutionId}`,
          sql`json_extract(${approvals.payload}, '$.actionName') = ${actionName}`,
        ),
      );
    const owner = rows.find(
      (row) => row.payload && approvedEntrySequence(row.payload as object) === sequence,
    );
    return owner ? read(owner) : null;
  }

  async claimExecution(id: string): Promise<boolean> {
    const rows = await this.db
      .update(approvals)
      .set({
        executionState: "running",
        executionError: null,
      })
      .where(
        and(
          eq(approvals.id, id),
          eq(approvals.status, "approved"),
          eq(approvals.executionState, "queued"),
        ),
      )
      .returning();
    this.changed(rows, "execution");
    return rows.length > 0;
  }

  /** Claim one exact approved effect before any external write. A replay or
   * concurrent invocation cannot reuse it, even while its root is running. */
  async claimApprovedEffect(id: string, actionName: string, argsHash: string): Promise<boolean> {
    const current = await this.findById(id);
    if (
      !current ||
      current.type !== "action_execution" ||
      current.status !== "approved" ||
      current.executionState !== "running"
    )
      return false;
    const payload = current.payload as Record<string, unknown> | null;
    if (
      !payload ||
      payload.actionName !== actionName ||
      "effectClaimedAt" in payload ||
      !payload.args ||
      typeof payload.args !== "object" ||
      Array.isArray(payload.args)
    )
      return false;
    if (hashArgs(payload.args as Record<string, unknown>) !== argsHash) return false;
    const claimed = await this.db
      .update(approvals)
      .set({ payload: { ...payload, effectClaimedAt: new Date().toISOString() } })
      .where(
        and(
          eq(approvals.id, id),
          eq(approvals.status, "approved"),
          eq(approvals.executionState, "running"),
          eq(approvals.payload, current.payload),
        ),
      )
      .returning({ id: approvals.id });
    return claimed.length === 1;
  }

  async markExecuted(id: string) {
    const rows = await this.db
      .update(approvals)
      .set({
        executedAt: new Date(),
        executionState: "succeeded",
        executionError: null,
      })
      .where(eq(approvals.id, id))
      .returning();
    this.changed(rows, "execution");
  }

  async markExecutionFailed(id: string, error: string) {
    const rows = await this.db
      .update(approvals)
      .set({
        executionState: "failed",
        executionError: error,
      })
      .where(eq(approvals.id, id))
      .returning();
    this.changed(rows, "execution");
  }

  /** Returns rootExecutionIds from action_execution approvals that are not yet in a terminal state. */
  async findActiveRootExecutionIds(): Promise<string[]> {
    const rows = await this.db
      .select({ payload: approvals.payload })
      .from(approvals)
      .where(activeActionExecutionApproval());
    const ids: string[] = [];
    for (const row of rows) {
      const payload = row.payload as Record<string, unknown> | null;
      if (payload && typeof payload.rootExecutionId === "string") {
        ids.push(payload.rootExecutionId);
      }
    }
    return ids;
  }

  /** Returns the args stored by active action-execution approvals for `actionName`. */
  async findActiveActionArgs(actionName: string): Promise<Record<string, unknown>[]> {
    const rows = await this.db
      .select({ payload: approvals.payload })
      .from(approvals)
      .where(activeActionExecutionApproval());
    return rows.flatMap(({ payload }) => {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
      const record = payload as Record<string, unknown>;
      const args = record.args;
      if (
        record.actionName !== actionName ||
        !args ||
        typeof args !== "object" ||
        Array.isArray(args)
      ) {
        return [];
      }
      return [args as Record<string, unknown>];
    });
  }

  async retryFailedExecution(id: string): Promise<RetryExecutionResult> {
    const existing = await this.findById(id);
    if (!existing) {
      return { outcome: "not_found" };
    }

    const rows = await this.db
      .update(approvals)
      .set({
        executionState: "queued",
        executionError: null,
        executedAt: null,
      })
      .where(
        and(
          eq(approvals.id, id),
          eq(approvals.type, "action_execution"),
          eq(approvals.status, "approved"),
          eq(approvals.executionState, "failed"),
        ),
      )
      .returning();

    if (rows.length === 0) {
      return {
        outcome: "not_retryable",
        approval: (await this.findById(id)) ?? existing,
      };
    }

    this.changed(rows, "execution");
    return { outcome: "queued", approval: read(rows[0]) };
  }
}
