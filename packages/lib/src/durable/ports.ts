// What the durable job core needs from outside it. The core holds only the
// algorithm; a store, a clock, a wake-up timer and telemetry are each swapped
// without touching it. Contract: rome-os/rome#3411.

/** Where a job is in its life. `pending` waits for its run-at time, `running` holds a lease, `done` and `dead` are final until pruned. */
export type JobState = "pending" | "running" | "done" | "dead";

/** A job as the store keeps it. Times are milliseconds since the epoch. */
export interface StoredJob {
  id: string;
  kind: string;
  payload: unknown;
  /** The caller's stable name for this piece of work, unique per kind while the job is kept. */
  dedupId: string | null;
  state: JobState;
  /** The earliest time the job may run. */
  runAt: number;
  /** How many runs started and counted. A run that answers "later" does not count. */
  attempts: number;
  /** When a running job's lease ends. Null unless running. */
  leaseUntil: number | null;
  lastError: string | null;
  createdAt: number;
  /** When the job became done or dead. Null otherwise. */
  finishedAt: number | null;
}

export interface NewJob {
  id: string;
  kind: string;
  payload: unknown;
  dedupId: string | null;
  runAt: number;
  createdAt: number;
}

/** How a claimed job ends one run. */
export type Settlement =
  | { state: "done"; at: number }
  | { state: "pending"; runAt: number; error: string | null; countAttempt: boolean }
  | { state: "dead"; at: number; error: string };

/**
 * Durable storage for jobs. Every method is atomic on its own.
 *
 * `Tx` is the store's transaction handle. A store that can share a caller's
 * transaction implements `insertIn`, so a job commits or rolls back with the
 * write that caused it.
 */
export interface JobStore<Tx = never> {
  /** Stores `job` as pending. Returns false, and stores nothing, when a kept job of the same kind has the same `dedupId`. */
  insert(job: NewJob): Promise<boolean>;
  /** `insert` inside the caller's open transaction. Synchronous, so it works inside a synchronous transaction. */
  insertIn?(tx: Tx, job: NewJob): boolean;
  /**
   * Moves up to `limit` pending jobs of `kind` whose run-at time is at or
   * before `now` to running, adds one to their attempts and sets their lease
   * to `leaseUntil`. Returns them, earliest run-at time first. A job is
   * returned by one claim only.
   */
  claim(kind: string, now: number, limit: number, leaseUntil: number): Promise<StoredJob[]>;
  /**
   * Writes the end of one run, only while the job is still running under
   * `attempts`. Returns false and writes nothing otherwise, so a run whose
   * lease ended and whose job another run took cannot overwrite it.
   */
  settle(id: string, attempts: number, settlement: Settlement): Promise<boolean>;
  /** Moves running jobs whose lease ended at or before `now` back to pending. Returns how many moved. */
  releaseExpired(now: number): Promise<number>;
  /** The earliest run-at time among pending jobs of `kind`, or null when none waits. */
  nextRunAt(kind: string): Promise<number | null>;
  /** Deletes done jobs of `kind` finished before `doneBefore` and dead ones finished before `deadBefore`. Returns how many it deleted. */
  prune(kind: string, doneBefore: number, deadBefore: number): Promise<number>;
  /** Moves a dead job back to pending with no attempts counted. Returns false when `id` is not a dead job. */
  requeue(id: string, runAt: number): Promise<boolean>;
}

export interface Clock {
  now(): number;
}

/** Calls `wake` once at or after `at`, until cancelled. */
export interface Wakeup {
  at(at: number, wake: () => void): () => void;
}

export type JobEvent =
  | { type: "done"; kind: string; id: string; attempts: number }
  | { type: "retry"; kind: string; id: string; attempts: number; error: string; runAt: number }
  | { type: "later"; kind: string; id: string; runAt: number }
  | { type: "dead"; kind: string; id: string; attempts: number; error: string }
  | { type: "lost"; kind: string; id: string; attempts: number }
  | { type: "released"; count: number }
  | { type: "pruned"; kind: string; count: number }
  | { type: "pass_failed"; kind: string; error: string };

export interface Telemetry {
  record(event: JobEvent): void;
}

export const systemClock: Clock = { now: () => Date.now() };

/** The longest delay `setTimeout` takes, about 24.8 days. A later wake-up re-arms when this one fires. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export const timerWakeup: Wakeup = {
  at(at, wake) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      const delay = at - Date.now();
      if (delay > MAX_TIMEOUT_MS) {
        timer = setTimeout(arm, MAX_TIMEOUT_MS);
      } else {
        timer = setTimeout(wake, Math.max(0, delay));
      }
      timer.unref?.();
    };
    arm();
    return () => clearTimeout(timer);
  },
};

export const noTelemetry: Telemetry = { record: () => {} };
