// In-memory ports for tests: a job store whose rows outlive any one
// DurableJobs instance, so a test can drop an instance mid-run to stand for a
// crash, and a manual clock that moves only when the test moves it.

import type { Clock, JobStore, NewJob, Settlement, StoredJob, Wakeup } from "./ports.js";

/** A transaction on a {@link MemoryJobStore}: inserts land only when {@link MemoryJobStore.transaction} returns. */
export interface MemoryTx {
  readonly inserts: NewJob[];
}

export class MemoryJobStore implements JobStore<MemoryTx> {
  readonly jobs = new Map<string, StoredJob>();

  async insert(job: NewJob): Promise<boolean> {
    return this.write(job);
  }

  insertIn(tx: MemoryTx, job: NewJob): boolean {
    if (this.isKept(job) || tx.inserts.some((other) => sameDedup(other, job))) return false;
    tx.inserts.push(job);
    return true;
  }

  /** Runs `fn` in a transaction. Its inserts are stored when it returns and dropped when it throws. */
  transaction<T>(fn: (tx: MemoryTx) => T): T {
    const tx: MemoryTx = { inserts: [] };
    const result = fn(tx);
    for (const job of tx.inserts) this.write(job);
    return result;
  }

  async claim(kind: string, now: number, limit: number, leaseUntil: number): Promise<StoredJob[]> {
    const due = [...this.jobs.values()]
      .filter((job) => job.kind === kind && job.state === "pending" && job.runAt <= now)
      .sort((a, b) => a.runAt - b.runAt)
      .slice(0, limit);
    for (const job of due) {
      job.state = "running";
      job.attempts += 1;
      job.leaseUntil = leaseUntil;
    }
    return due.map((job) => ({ ...job }));
  }

  async settle(id: string, attempts: number, settlement: Settlement): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job || job.state !== "running" || job.attempts !== attempts) return false;
    job.leaseUntil = null;
    job.state = settlement.state;
    if (settlement.state === "pending") {
      job.runAt = settlement.runAt;
      if (settlement.error !== null) job.lastError = settlement.error;
      if (!settlement.countAttempt) job.attempts -= 1;
    } else {
      job.finishedAt = settlement.at;
      if (settlement.state === "dead") job.lastError = settlement.error;
    }
    return true;
  }

  async releaseExpired(now: number): Promise<number> {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.state === "running" && job.leaseUntil !== null && job.leaseUntil <= now) {
        job.state = "pending";
        job.leaseUntil = null;
        count += 1;
      }
    }
    return count;
  }

  async nextRunAt(kind: string): Promise<number | null> {
    let next: number | null = null;
    for (const job of this.jobs.values()) {
      if (job.kind === kind && job.state === "pending" && (next === null || job.runAt < next)) {
        next = job.runAt;
      }
    }
    return next;
  }

  async prune(kind: string, doneBefore: number, deadBefore: number): Promise<number> {
    let count = 0;
    for (const [id, job] of this.jobs) {
      if (job.kind !== kind || job.finishedAt === null) continue;
      const before = job.state === "done" ? doneBefore : job.state === "dead" ? deadBefore : null;
      if (before !== null && job.finishedAt < before) {
        this.jobs.delete(id);
        count += 1;
      }
    }
    return count;
  }

  async requeue(id: string, runAt: number): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job || job.state !== "dead") return false;
    Object.assign(job, { state: "pending", runAt, attempts: 0, finishedAt: null });
    return true;
  }

  private write(job: NewJob): boolean {
    if (this.isKept(job)) return false;
    this.jobs.set(job.id, {
      ...job,
      state: "pending",
      attempts: 0,
      leaseUntil: null,
      lastError: null,
      finishedAt: null,
    });
    return true;
  }

  private isKept(job: NewJob): boolean {
    if (job.dedupId === null) return false;
    for (const other of this.jobs.values()) if (sameDedup(other, job)) return true;
    return false;
  }
}

function sameDedup(a: { kind: string; dedupId: string | null }, b: NewJob): boolean {
  return a.kind === b.kind && a.dedupId !== null && a.dedupId === b.dedupId;
}

/** A clock and wake-up timer that move only when {@link advance} moves them. */
export class ManualTime implements Clock, Wakeup {
  private current: number;
  private timers: { at: number; wake: () => void }[] = [];

  constructor(start = Date.UTC(2026, 0, 1)) {
    this.current = start;
  }

  now(): number {
    return this.current;
  }

  at(at: number, wake: () => void): () => void {
    const timer = { at, wake };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((other) => other !== timer);
    };
  }

  /** Moves time forward by `ms`, firing each wake-up due on the way in time order, and lets the work they start settle. */
  async advance(ms: number): Promise<void> {
    const end = this.current + ms;
    for (;;) {
      await settleMicrotasks();
      const due = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.current = Math.max(this.current, due.at);
      due.wake();
    }
    this.current = end;
    await settleMicrotasks();
  }
}

async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}
