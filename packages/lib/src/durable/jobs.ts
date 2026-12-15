// Durable jobs: a piece of work commits with the write that caused it, then
// runs at least once. Contract: rome-os/rome#3411 D10 to D20.
//
// The state machine, with `now` from the clock:
//   enqueue                         -> pending (unless the dedup id is kept)
//   pending, runAt <= now           -> running, attempts + 1, lease = now + timeout + grace
//   handler succeeds                -> done
//   handler answers "later"         -> pending at now + its delay, the attempt not counted
//   handler fails or times out      -> pending at now + backoff, or dead at the attempt limit
//   handler answers "dead"          -> dead
//   running, lease ended            -> pending (a crashed run)
//   done or dead past its retention -> deleted

import {
  noTelemetry,
  systemClock,
  timerWakeup,
  type Clock,
  type JobStore,
  type NewJob,
  type Settlement,
  type StoredJob,
  type Telemetry,
  type Wakeup,
} from "./ports.js";

/** One job as its handler sees it. */
export interface JobRun<P> {
  id: string;
  payload: P;
  dedupId: string | null;
  /** 1 on the first counted run. */
  attempt: number;
  createdAt: number;
}

/** How a handler ends a run. Returning nothing means done, and throwing means failed. */
export type JobOutcome =
  | { outcome: "done" }
  | { outcome: "failed"; error: string }
  /** Not now, and not a failure: runs again after `inMs` without counting this attempt. */
  | { outcome: "later"; inMs: number }
  /** Can never succeed: dead at once, whatever attempts remain. */
  | { outcome: "dead"; error: string };

export const done: JobOutcome = { outcome: "done" };
export const later = (inMs: number): JobOutcome => ({ outcome: "later", inMs });
export const failed = (error: string): JobOutcome => ({ outcome: "failed", error });
export const dead = (error: string): JobOutcome => ({ outcome: "dead", error });

export interface JobKindOptions {
  /** Counted runs before a failing job becomes dead. 8 unless given. */
  maxAttempts?: number;
  /** Delay before the run after a failure: `firstMs`, doubling each attempt, at most `maxMs`. 1 second to 1 hour unless given. */
  backoff?: { firstMs: number; maxMs: number };
  /** How long one run may take before it counts as failed. 5 minutes unless given. */
  timeoutMs?: number;
  /** How long a done job is kept, which is how long its dedup id still refuses a repeat. 24 hours unless given. */
  keepDoneMs?: number;
  /** How long a dead job is kept. 30 days unless given. */
  keepDeadMs?: number;
  /** Most jobs one handler call receives. 1 unless given. */
  batchSize?: number;
  /** Most handler calls of this kind running at once in this process. 4 unless given. */
  concurrency?: number;
}

type Handler<P> =
  | { one: (job: JobRun<P>, signal: AbortSignal) => Promise<JobOutcome | void> }
  | {
      /** Answers one outcome for every job, or one per job id. A job the map leaves out is done. */
      batch: (
        jobs: JobRun<P>[],
        signal: AbortSignal,
      ) => Promise<JobOutcome | Map<string, JobOutcome> | void>;
    };

export interface EnqueueOptions {
  /** The caller's stable name for this piece of work. A second enqueue under it is refused while the first job is kept. */
  dedupId?: string;
  /** The earliest time, in milliseconds since the epoch, the job may run. Now unless given. */
  runAt?: number;
}

export interface DurableJobsOptions<Tx> {
  store: JobStore<Tx>;
  clock?: Clock;
  wakeup?: Wakeup;
  telemetry?: Telemetry;
  /** How often each kind looks for due jobs when nothing woke it sooner. Jobs another process stores are found this way. 30 seconds unless given. */
  pollMs?: number;
  /** Lease beyond a run's time limit, before another run may take a crashed run's job. 30 seconds unless given. */
  leaseGraceMs?: number;
  newId?: () => string;
}

class JobTimeout extends Error {
  constructor(ms: number) {
    super(`run took longer than ${ms} ms`);
    this.name = "JobTimeout";
  }
}

interface Kind {
  name: string;
  handler: Handler<unknown>;
  maxAttempts: number;
  backoff: { firstMs: number; maxMs: number };
  timeoutMs: number;
  keepDoneMs: number;
  keepDeadMs: number;
  batchSize: number;
  concurrency: number;
  running: Set<Promise<void>>;
  pass: Promise<void> | null;
  passAgain: boolean;
  cancelWake: (() => void) | null;
  lastPruneAt: number;
}

const PRUNE_EVERY_MS = 60 * 60 * 1000;

/**
 * Runs registered kinds of jobs from a {@link JobStore}. One instance per
 * process. Several processes may share one store: the store's claim gives a
 * job to one run at a time.
 */
export class DurableJobs<Tx = never> {
  private readonly store: JobStore<Tx>;
  private readonly clock: Clock;
  private readonly wakeup: Wakeup;
  private readonly telemetry: Telemetry;
  private readonly pollMs: number;
  private readonly leaseGraceMs: number;
  private readonly newId: () => string;
  private readonly kinds = new Map<string, Kind>();
  private started = false;
  private stopped = false;

  constructor(options: DurableJobsOptions<Tx>) {
    this.store = options.store;
    this.clock = options.clock ?? systemClock;
    this.wakeup = options.wakeup ?? timerWakeup;
    this.telemetry = options.telemetry ?? noTelemetry;
    this.pollMs = options.pollMs ?? 30_000;
    this.leaseGraceMs = options.leaseGraceMs ?? 30_000;
    this.newId = options.newId ?? (() => globalThis.crypto.randomUUID());
  }

  /** Registers the handler of `kind`. Call once per kind, before {@link start}. The handler must be idempotent: a crash between its effect and the record of it runs the job again. */
  register<P>(
    kind: string,
    handle: (job: JobRun<P>, signal: AbortSignal) => Promise<JobOutcome | void>,
    options?: Omit<JobKindOptions, "batchSize">,
  ): void {
    this.add(kind, { one: handle as never }, options ?? {});
  }

  /** Like {@link register}, with up to `batchSize` jobs per call. */
  registerBatch<P>(
    kind: string,
    handle: (
      jobs: JobRun<P>[],
      signal: AbortSignal,
    ) => Promise<JobOutcome | Map<string, JobOutcome> | void>,
    options: JobKindOptions & { batchSize: number },
  ): void {
    this.add(kind, { batch: handle as never }, options);
  }

  /** Stores a job of `kind` in its own transaction. Resolves false when the dedup id is kept. */
  async enqueue(kind: string, payload: unknown, options: EnqueueOptions = {}): Promise<boolean> {
    const stored = await this.store.insert(this.newJob(kind, payload, options));
    if (stored) this.poke(kind);
    return stored;
  }

  /**
   * Stores a job of `kind` inside the caller's open transaction `tx`, so it
   * commits or rolls back with the caller's writes. Returns false when the
   * dedup id is kept. Throws when the store cannot share a transaction.
   */
  enqueueIn(tx: Tx, kind: string, payload: unknown, options: EnqueueOptions = {}): boolean {
    if (!this.store.insertIn) throw new Error("this job store cannot share a transaction");
    const stored = this.store.insertIn(tx, this.newJob(kind, payload, options));
    // The transaction has not committed yet. A pass that runs first finds
    // nothing and the poll finds the job later.
    if (stored) queueMicrotask(() => this.poke(kind));
    return stored;
  }

  /** Moves a dead job back to pending, to run now with its attempts reset. */
  async requeue(id: string): Promise<boolean> {
    const moved = await this.store.requeue(id, this.clock.now());
    if (moved) for (const kind of this.kinds.keys()) this.poke(kind);
    return moved;
  }

  /** Starts running due jobs of every registered kind. */
  start(): void {
    if (this.started) return;
    this.started = true;
    for (const kind of this.kinds.keys()) this.poke(kind);
  }

  /** Stops claiming jobs and waits for the runs in progress. A run past its time limit is not waited for. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const kind of this.kinds.values()) {
      kind.cancelWake?.();
      kind.cancelWake = null;
    }
    await this.idle();
  }

  /** Waits until no pass and no run is in progress for `kinds`, or for every kind. */
  async idle(kinds?: string[]): Promise<void> {
    for (;;) {
      const watched = kinds ? kinds.map((name) => this.kindOf(name)) : [...this.kinds.values()];
      const busy = watched.flatMap((kind) => [...(kind.pass ? [kind.pass] : []), ...kind.running]);
      if (busy.length === 0) return;
      await Promise.allSettled(busy);
    }
  }

  /** Runs every due job of `kind`, or of every kind, and waits until they end. For tests and manual triggers. */
  async runDue(kind?: string): Promise<void> {
    const names = kind ? [kind] : [...this.kinds.keys()];
    await Promise.all(names.map((name) => this.pass(this.kindOf(name))));
    await this.idle(names);
  }

  private add(name: string, handler: Handler<unknown>, options: JobKindOptions): void {
    if (this.kinds.has(name)) throw new Error(`job kind "${name}" is already registered`);
    this.kinds.set(name, {
      name,
      handler,
      maxAttempts: options.maxAttempts ?? 8,
      backoff: options.backoff ?? { firstMs: 1_000, maxMs: 60 * 60 * 1000 },
      timeoutMs: options.timeoutMs ?? 5 * 60 * 1000,
      keepDoneMs: options.keepDoneMs ?? 24 * 60 * 60 * 1000,
      keepDeadMs: options.keepDeadMs ?? 30 * 24 * 60 * 60 * 1000,
      batchSize: options.batchSize ?? 1,
      concurrency: options.concurrency ?? 4,
      running: new Set(),
      pass: null,
      passAgain: false,
      cancelWake: null,
      lastPruneAt: 0,
    });
    if (this.started) this.poke(name);
  }

  private newJob(kind: string, payload: unknown, options: EnqueueOptions): NewJob {
    const now = this.clock.now();
    return {
      id: this.newId(),
      kind,
      payload,
      dedupId: options.dedupId ?? null,
      runAt: options.runAt ?? now,
      createdAt: now,
    };
  }

  private kindOf(name: string): Kind {
    const kind = this.kinds.get(name);
    if (!kind) throw new Error(`job kind "${name}" is not registered`);
    return kind;
  }

  private poke(name: string): void {
    const kind = this.kinds.get(name);
    if (!kind || !this.started || this.stopped) return;
    void this.pass(kind);
  }

  // One pass per kind at a time. A poke during a pass asks for one more pass
  // after it, so a job stored while the pass read the store is not left for
  // the poll.
  private pass(kind: Kind): Promise<void> {
    if (kind.pass) {
      kind.passAgain = true;
      return kind.pass;
    }
    kind.pass = this.runPass(kind)
      .catch((err: unknown) => {
        this.telemetry.record({ type: "pass_failed", kind: kind.name, error: messageOf(err) });
      })
      .finally(() => {
        kind.pass = null;
        if (kind.passAgain && !this.stopped) {
          kind.passAgain = false;
          void this.pass(kind);
        } else {
          void this.armWake(kind);
        }
      });
    return kind.pass;
  }

  private async runPass(kind: Kind): Promise<void> {
    if (this.stopped) return;
    const now = this.clock.now();
    const released = await this.store.releaseExpired(now);
    if (released > 0) this.telemetry.record({ type: "released", count: released });
    if (now - kind.lastPruneAt >= PRUNE_EVERY_MS) {
      kind.lastPruneAt = now;
      const pruned = await this.store.prune(
        kind.name,
        now - kind.keepDoneMs,
        now - kind.keepDeadMs,
      );
      if (pruned > 0) this.telemetry.record({ type: "pruned", kind: kind.name, count: pruned });
    }
    while (!this.stopped && kind.running.size < kind.concurrency) {
      const leaseUntil = now + kind.timeoutMs + this.leaseGraceMs;
      const claimed = await this.store.claim(kind.name, now, kind.batchSize, leaseUntil);
      if (claimed.length === 0) return;
      const run = this.runClaimed(kind, claimed).finally(() => {
        kind.running.delete(run);
        if (!this.stopped) void this.pass(kind);
      });
      kind.running.add(run);
    }
  }

  private async armWake(kind: Kind): Promise<void> {
    if (this.stopped) return;
    kind.cancelWake?.();
    const now = this.clock.now();
    let at = now + this.pollMs;
    try {
      const next = await this.store.nextRunAt(kind.name);
      if (next !== null) at = Math.min(at, Math.max(next, now));
    } catch (err) {
      this.telemetry.record({ type: "pass_failed", kind: kind.name, error: messageOf(err) });
    }
    if (this.stopped || kind.pass) return;
    kind.cancelWake = this.wakeup.at(at, () => {
      kind.cancelWake = null;
      void this.pass(kind);
    });
  }

  private async runClaimed(kind: Kind, claimed: StoredJob[]): Promise<void> {
    const runs: JobRun<unknown>[] = claimed.map((job) => ({
      id: job.id,
      payload: job.payload,
      dedupId: job.dedupId,
      attempt: job.attempts,
      createdAt: job.createdAt,
    }));
    const abort = new AbortController();
    let cancelTimer = () => {};
    const timedOut = new Promise<never>((_, reject) => {
      cancelTimer = this.wakeup.at(this.clock.now() + kind.timeoutMs, () => {
        const error = new JobTimeout(kind.timeoutMs);
        abort.abort(error);
        reject(error);
      });
    });
    timedOut.catch(() => {});

    let outcomes: Map<string, JobOutcome>;
    try {
      const work =
        "one" in kind.handler
          ? kind.handler.one(runs[0]!, abort.signal)
          : kind.handler.batch(runs, abort.signal);
      // A handler that ignores the abort keeps running after its time limit,
      // and its late outcome is dropped: the job already ran again or will.
      void Promise.resolve(work).catch(() => {});
      const answer = await Promise.race([work, timedOut]);
      outcomes = outcomesFor(runs, answer);
    } catch (err) {
      outcomes = new Map(runs.map((run) => [run.id, failed(messageOf(err))]));
    } finally {
      cancelTimer();
    }

    await Promise.all(claimed.map((job) => this.settle(kind, job, outcomes.get(job.id) ?? done)));
  }

  private async settle(kind: Kind, job: StoredJob, outcome: JobOutcome): Promise<void> {
    const now = this.clock.now();
    let settlement: Settlement;
    switch (outcome.outcome) {
      case "done":
        settlement = { state: "done", at: now };
        break;
      case "later":
        settlement = {
          state: "pending",
          runAt: now + outcome.inMs,
          error: null,
          countAttempt: false,
        };
        break;
      case "dead":
        settlement = { state: "dead", at: now, error: outcome.error };
        break;
      case "failed":
        settlement =
          job.attempts >= kind.maxAttempts
            ? { state: "dead", at: now, error: outcome.error }
            : {
                state: "pending",
                runAt: now + backoffMs(kind.backoff, job.attempts),
                error: outcome.error,
                countAttempt: true,
              };
        break;
    }
    const written = await this.store.settle(job.id, job.attempts, settlement);
    if (!written) {
      this.telemetry.record({ type: "lost", kind: kind.name, id: job.id, attempts: job.attempts });
      return;
    }
    if (settlement.state === "done") {
      this.telemetry.record({ type: "done", kind: kind.name, id: job.id, attempts: job.attempts });
    } else if (settlement.state === "dead") {
      this.telemetry.record({
        type: "dead",
        kind: kind.name,
        id: job.id,
        attempts: job.attempts,
        error: settlement.error,
      });
    } else if (settlement.countAttempt) {
      this.telemetry.record({
        type: "retry",
        kind: kind.name,
        id: job.id,
        attempts: job.attempts,
        error: settlement.error ?? "",
        runAt: settlement.runAt,
      });
    } else {
      this.telemetry.record({
        type: "later",
        kind: kind.name,
        id: job.id,
        runAt: settlement.runAt,
      });
    }
  }
}

function outcomesFor(
  runs: JobRun<unknown>[],
  answer: JobOutcome | Map<string, JobOutcome> | void,
): Map<string, JobOutcome> {
  if (answer instanceof Map) return answer;
  const each = answer ?? done;
  return new Map(runs.map((run) => [run.id, each]));
}

/** The delay after the `attempts`-th failed run. */
export function backoffMs(backoff: { firstMs: number; maxMs: number }, attempts: number): number {
  return Math.min(backoff.maxMs, backoff.firstMs * 2 ** Math.max(0, attempts - 1));
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
