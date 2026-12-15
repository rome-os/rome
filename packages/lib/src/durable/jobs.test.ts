import { describe, expect, it } from "@rstest/core";
import { dead, DurableJobs, later, type JobRun } from "./jobs.js";
import type { JobEvent } from "./ports.js";
import { ManualTime, MemoryJobStore, type MemoryTx } from "./testing.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

function setup(store = new MemoryJobStore(), time = new ManualTime()) {
  const events: JobEvent[] = [];
  const jobs = new DurableJobs<MemoryTx>({
    store,
    clock: time,
    wakeup: time,
    telemetry: { record: (event) => events.push(event) },
    leaseGraceMs: 10 * SECOND,
  });
  return { store, time, jobs, events };
}

const stateOf = (store: MemoryJobStore) => [...store.jobs.values()].map((job) => job.state);

describe("durable jobs", () => {
  it("never loses a job committed with the write that caused it, and stores none when that write rolls back (D10)", async () => {
    const { store, jobs } = setup();
    const ran: unknown[] = [];
    jobs.register("send", async (job) => {
      ran.push(job.payload);
    });
    jobs.start();

    store.transaction((tx) => jobs.enqueueIn(tx, "send", "kept"));
    expect(() =>
      store.transaction((tx) => {
        jobs.enqueueIn(tx, "send", "rolled back");
        throw new Error("the caller's write failed");
      }),
    ).toThrow("the caller's write failed");
    await jobs.runDue();

    expect(ran).toEqual(["kept"]);
  });

  it("runs a job again after a crash cut its run off, once the lease ends (D11)", async () => {
    const store = new MemoryJobStore();
    const time = new ManualTime();
    // The first process's timers never fire: once it dies, nothing of it acts.
    const first = new DurableJobs<MemoryTx>({
      store,
      clock: time,
      wakeup: new ManualTime(),
      leaseGraceMs: 10 * SECOND,
    });
    let calls = 0;
    first.register(
      "send",
      () => {
        calls += 1;
        return new Promise<void>(() => {});
      },
      { timeoutMs: MINUTE },
    );
    first.start();
    await first.enqueue("send", "x");
    await time.advance(0);
    expect(calls).toBe(1);

    // The process dies: its instance and its timers are gone, the store stays.
    const restarted = new DurableJobs<MemoryTx>({
      store,
      clock: time,
      wakeup: new ManualTime(time.now()),
      leaseGraceMs: 10 * SECOND,
    });
    const ranAfter: string[] = [];
    restarted.register<string>(
      "send",
      async (job) => {
        ranAfter.push(job.payload);
      },
      { timeoutMs: MINUTE },
    );
    restarted.start();

    await restarted.runDue();
    expect(ranAfter).toEqual([]);

    await time.advance(MINUTE + 10 * SECOND);
    await restarted.runDue();
    expect(ranAfter).toEqual(["x"]);
    expect(stateOf(store)).toEqual(["done"]);
  });

  it("retries a failing job with doubling delays and makes it dead at the attempt limit, keeping its error (D11, D15)", async () => {
    const { store, time, jobs, events } = setup();
    const attempts: number[] = [];
    jobs.register(
      "send",
      async (job) => {
        attempts.push(job.attempt);
        throw new Error("server said 500");
      },
      { maxAttempts: 3, backoff: { firstMs: SECOND, maxMs: HOUR } },
    );
    jobs.start();
    await jobs.enqueue("send", "x");

    await time.advance(0);
    expect(attempts).toEqual([1]);
    await time.advance(SECOND - 1);
    expect(attempts).toEqual([1]);
    await time.advance(1);
    expect(attempts).toEqual([1, 2]);
    await time.advance(2 * SECOND);
    expect(attempts).toEqual([1, 2, 3]);

    const [job] = store.jobs.values();
    expect(job?.state).toBe("dead");
    expect(job?.lastError).toBe("server said 500");
    expect(events.filter((e) => e.type === "dead")).toHaveLength(1);

    expect(await jobs.requeue(job!.id)).toBe(true);
    await time.advance(0);
    expect(attempts).toEqual([1, 2, 3, 1]);
  });

  it("never runs a job before its run-at time (D12)", async () => {
    const { time, jobs } = setup();
    const ranAt: number[] = [];
    jobs.register("remind", async () => {
      ranAt.push(time.now());
    });
    jobs.start();
    const due = time.now() + 3 * HOUR;
    await jobs.enqueue("remind", null, { runAt: due });

    await time.advance(3 * HOUR - 1);
    expect(ranAt).toEqual([]);
    await time.advance(1);
    expect(ranAt).toEqual([due]);
  });

  it("refuses a second job under a kept dedup id, and takes it again once the done job is pruned (D13)", async () => {
    const { store, time, jobs } = setup();
    let runs = 0;
    jobs.register(
      "send",
      async () => {
        runs += 1;
      },
      { keepDoneMs: HOUR },
    );
    jobs.start();

    expect(await jobs.enqueue("send", 1, { dedupId: "event-7" })).toBe(true);
    expect(await jobs.enqueue("send", 2, { dedupId: "event-7" })).toBe(false);
    await time.advance(0);
    expect(await jobs.enqueue("send", 3, { dedupId: "event-7" })).toBe(false);
    expect(runs).toBe(1);

    await time.advance(2 * HOUR);
    await jobs.runDue();
    expect(store.jobs.size).toBe(0);
    expect(await jobs.enqueue("send", 4, { dedupId: "event-7" })).toBe(true);
  });

  it("never runs one job twice at once, and drops the outcome of a run whose lease another run took over (D14)", async () => {
    const store = new MemoryJobStore();
    const time = new ManualTime();
    const a = setup(store, time);
    const b = new DurableJobs<MemoryTx>({
      store,
      clock: time,
      wakeup: time,
      leaseGraceMs: 10 * SECOND,
      telemetry: { record: (e) => a.events.push(e) },
    });
    let running = 0;
    let most = 0;
    let finishFirst!: () => void;
    const handler = (job: JobRun<unknown>) => {
      running += 1;
      most = Math.max(most, running);
      return new Promise<void>((resolve) => {
        if (job.attempt === 1) finishFirst = resolve;
        else resolve();
      }).finally(() => {
        running -= 1;
      });
    };
    a.jobs.register("send", handler, { timeoutMs: MINUTE });
    b.register("send", handler, { timeoutMs: MINUTE });
    a.jobs.start();
    b.start();
    await a.jobs.enqueue("send", "x");
    await b.runDue();
    await time.advance(0);
    expect(most).toBe(1);

    // The first run stalls in a way its process cannot see, past its lease.
    // Its own time limit is held back so only the lease ends it.
    store.jobs.forEach((job) => {
      job.leaseUntil = time.now();
    });
    await b.runDue();
    finishFirst();
    await a.jobs.idle();

    const [job] = store.jobs.values();
    expect(job?.state).toBe("done");
    expect(job?.attempts).toBe(2);
  });

  it("keeps one failing job from blocking another (D16)", async () => {
    const { time, jobs } = setup();
    const ran: string[] = [];
    jobs.register<string>(
      "send",
      async (job) => {
        if (job.payload === "bad") throw new Error("no");
        ran.push(job.payload);
      },
      { concurrency: 1 },
    );
    jobs.start();
    await jobs.enqueue("send", "bad");
    await jobs.enqueue("send", "good");
    await time.advance(0);
    expect(ran).toEqual(["good"]);
  });

  it("counts a run past its time limit as failed and aborts its signal", async () => {
    const { store, time, jobs } = setup();
    let aborted = false;
    jobs.register(
      "slow",
      (_job, signal) => {
        signal.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise<void>(() => {});
      },
      { timeoutMs: MINUTE, backoff: { firstMs: HOUR, maxMs: HOUR } },
    );
    jobs.start();
    await jobs.enqueue("slow", null);
    await time.advance(MINUTE);
    expect(aborted).toBe(true);
    const [job] = store.jobs.values();
    expect(job?.state).toBe("pending");
    expect(job?.lastError).toContain("longer than");
  });

  it("runs a job answering later again without counting the attempt, and makes one answering dead dead at once", async () => {
    const { store, time, jobs } = setup();
    let calls = 0;
    jobs.register<string>(
      "send",
      async (job) => {
        calls += 1;
        if (job.payload === "refused") return dead("400 Bad Request");
        return calls < 4 ? later(MINUTE) : undefined;
      },
      { maxAttempts: 2 },
    );
    jobs.start();
    await jobs.enqueue("send", "signed out");
    await time.advance(3 * MINUTE);
    const [waiting] = store.jobs.values();
    expect(waiting?.state).toBe("done");
    expect(waiting?.attempts).toBe(1);

    await jobs.enqueue("send", "refused");
    await time.advance(0);
    expect([...store.jobs.values()].find((job) => job.payload === "refused")?.state).toBe("dead");
  });

  it("hands a batch handler several jobs in one call and settles each by its own outcome", async () => {
    const { store, time, jobs } = setup();
    const calls: string[][] = [];
    jobs.registerBatch<string>(
      "report",
      async (batch) => {
        calls.push(batch.map((job) => job.payload));
        return new Map(
          batch.map((job) => [
            job.id,
            job.payload === "c" ? dead("rejected") : { outcome: "done" as const },
          ]),
        );
      },
      { batchSize: 2, concurrency: 1 },
    );
    for (const payload of ["a", "b", "c"]) await jobs.enqueue("report", payload);
    jobs.start();
    await time.advance(0);
    expect(calls).toEqual([["a", "b"], ["c"]]);
    expect(stateOf(store).sort()).toEqual(["dead", "done", "done"]);
  });
});
