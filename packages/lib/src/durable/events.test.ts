import { describe, expect, it } from "@rstest/core";
import { DurableEvents, type DurableEvent } from "./events.js";
import { DurableJobs } from "./jobs.js";
import { ManualTime, MemoryJobStore, type MemoryTx } from "./testing.js";

function setup() {
  const store = new MemoryJobStore();
  const time = new ManualTime();
  const jobs = new DurableJobs<MemoryTx>({ store, clock: time, wakeup: time });
  const events = new DurableEvents(jobs, { now: () => time.now() });
  return { store, time, jobs, events };
}

describe("durable events", () => {
  it("delivers a published event to every subscriber registered then, with the publish in the caller's transaction (D29, D30)", async () => {
    const { store, time, jobs, events } = setup();
    const seen: string[] = [];
    events.subscribe("audit", { handle: async (event) => void seen.push(`audit:${event.name}`) });
    events.subscribe("mail", {
      accepts: (event) => event.name === "order.placed",
      handle: async (event) => void seen.push(`mail:${event.name}`),
    });
    jobs.start();

    store.transaction((tx) => events.publishIn(tx, { name: "order.placed", payload: {} }));
    await events.publish({ name: "order.viewed", payload: {} });
    await time.advance(0);

    expect(seen.sort()).toEqual(["audit:order.placed", "audit:order.viewed", "mail:order.placed"]);
  });

  it("keeps one failing subscriber from running another again, and retries only the one that failed (D31)", async () => {
    const { time, jobs, events } = setup();
    let ok = 0;
    let flaky = 0;
    events.subscribe("ok", { handle: async () => void ok++ });
    events.subscribe("flaky", {
      handle: async () => {
        flaky += 1;
        if (flaky === 1) throw new Error("once");
      },
      options: { backoff: { firstMs: 1_000, maxMs: 1_000 } },
    });
    jobs.start();
    await events.publish({ name: "x", payload: {} });
    await time.advance(1_000);
    expect({ ok, flaky }).toEqual({ ok: 1, flaky: 2 });
  });

  it("makes one delivery per target, each retried alone", async () => {
    const { time, jobs, events } = setup();
    const fired: string[] = [];
    let failedOnce = false;
    events.subscribe("routines", {
      targets: () => ["r1", "r2"],
      handle: async (_event, target) => {
        if (target === "r2" && !failedOnce) {
          failedOnce = true;
          throw new Error("busy");
        }
        fired.push(target);
      },
      options: { backoff: { firstMs: 1_000, maxMs: 1_000 } },
    });
    jobs.start();
    await events.publish({ name: "x", payload: {} });
    await time.advance(1_000);
    expect(fired.sort()).toEqual(["r1", "r2"]);
  });

  it("publishes without waiting for a subscriber (D32), and gives a late subscriber nothing published before it (D33)", async () => {
    const { store, time, jobs, events } = setup();
    events.subscribe("slow", { handle: () => new Promise(() => {}) });
    jobs.start();
    const published: DurableEvent = await events.publish({ name: "x", payload: { n: 1 } });
    expect(published.payload).toEqual({ n: 1 });

    const before = store.jobs.size;
    events.subscribe("late", { handle: async () => {} });
    await time.advance(0);
    expect(store.jobs.size).toBe(before);
  });
});
