// The usage outbox as the durable job store for usage events
// (rome-os/rome#3411). Each row is one pending job. A job that ends, done or
// dead, is deleted. Run state (lease, next run time, attempts) lives in
// memory: one process sends usage, and a row stays until its event is sent
// or dropped, so a restart only resets the attempt count.

import type { JobStore, NewJob, Settlement, StoredJob } from "@rome-os/libs/durable";
import { asc, eq } from "drizzle-orm";
import { type QueuedUsage, USAGE_JOB_KIND, type UsageEvent } from "../../usage/events.js";
import type { DrizzleDb } from "../index.js";
import { usageOutbox } from "../schema.js";

export interface QueuedUsageEvent {
  seq: number;
  event: UsageEvent;
}

interface RunState {
  state: "pending" | "running";
  runAt: number;
  attempts: number;
  leaseUntil: number | null;
  lastError: string | null;
}

const fresh = (): RunState => ({
  state: "pending",
  runAt: 0,
  attempts: 0,
  leaseUntil: null,
  lastError: null,
});

export class UsageOutboxRepository implements JobStore {
  private readonly runs = new Map<string, RunState>();

  constructor(private readonly db: DrizzleDb) {}

  /** Queues an event; an event with the same type and id already queued wins. */
  async insert(job: NewJob): Promise<boolean> {
    if (job.kind !== USAGE_JOB_KIND)
      throw new Error(`the usage outbox holds no "${job.kind}" jobs`);
    const { event, credential } = job.payload as QueuedUsage;
    const inserted = await this.db
      .insert(usageOutbox)
      .values({
        type: event.type,
        eventId: event.eventId,
        payload: event,
        credential,
        createdAt: new Date(job.createdAt),
      })
      .onConflictDoNothing()
      .returning({ seq: usageOutbox.seq });
    const row = inserted[0];
    if (row) this.runs.set(String(row.seq), { ...fresh(), runAt: job.runAt });
    return row !== undefined;
  }

  async claim(kind: string, now: number, limit: number, leaseUntil: number): Promise<StoredJob[]> {
    if (kind !== USAGE_JOB_KIND) return [];
    const rows = await this.db.select().from(usageOutbox).orderBy(asc(usageOutbox.seq));
    const claimed: StoredJob[] = [];
    for (const row of rows) {
      if (claimed.length === limit) break;
      const id = String(row.seq);
      const run = this.runOf(id);
      if (run.state !== "pending" || run.runAt > now) continue;
      run.state = "running";
      run.attempts += 1;
      run.leaseUntil = leaseUntil;
      claimed.push({
        id,
        kind,
        payload: { event: row.payload, credential: row.credential } satisfies QueuedUsage,
        dedupId: `${row.type}:${row.eventId}`,
        state: "running",
        runAt: run.runAt,
        attempts: run.attempts,
        leaseUntil,
        lastError: run.lastError,
        createdAt: row.createdAt.getTime(),
        finishedAt: null,
      });
    }
    return claimed;
  }

  async settle(id: string, attempts: number, settlement: Settlement): Promise<boolean> {
    const run = this.runs.get(id);
    if (!run || run.state !== "running" || run.attempts !== attempts) return false;
    if (settlement.state === "pending") {
      run.state = "pending";
      run.runAt = settlement.runAt;
      run.leaseUntil = null;
      if (settlement.error !== null) run.lastError = settlement.error;
      if (!settlement.countAttempt) run.attempts -= 1;
      return true;
    }
    this.runs.delete(id);
    await this.db.delete(usageOutbox).where(eq(usageOutbox.seq, Number(id)));
    return true;
  }

  async releaseExpired(now: number): Promise<number> {
    let released = 0;
    for (const run of this.runs.values()) {
      if (run.state === "running" && run.leaseUntil !== null && run.leaseUntil <= now) {
        run.state = "pending";
        run.leaseUntil = null;
        released += 1;
      }
    }
    return released;
  }

  async nextRunAt(kind: string): Promise<number | null> {
    if (kind !== USAGE_JOB_KIND) return null;
    const rows = await this.db.select({ seq: usageOutbox.seq }).from(usageOutbox);
    let next: number | null = null;
    for (const row of rows) {
      const run = this.runOf(String(row.seq));
      if (run.state === "pending" && (next === null || run.runAt < next)) next = run.runAt;
    }
    return next;
  }

  /** Ended jobs are deleted when they end, so nothing is left to prune. */
  async prune(): Promise<number> {
    return 0;
  }

  /** Dead jobs are deleted when they die, so none can be run again. */
  async requeue(): Promise<boolean> {
    return false;
  }

  /** The oldest events queued under `credential`, in enqueue order. */
  async peek(credential: string, limit: number): Promise<QueuedUsageEvent[]> {
    const rows = await this.db
      .select({ seq: usageOutbox.seq, payload: usageOutbox.payload })
      .from(usageOutbox)
      .where(eq(usageOutbox.credential, credential))
      .orderBy(asc(usageOutbox.seq))
      .limit(limit);
    return rows.map((row) => ({ seq: row.seq, event: row.payload }));
  }

  // A row this process has not seen, queued before a restart, starts due now.
  private runOf(id: string): RunState {
    let run = this.runs.get(id);
    if (!run) {
      run = fresh();
      this.runs.set(id, run);
    }
    return run;
  }
}
