import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import type { NewJob } from "@rome-os/libs/durable";
import { createTestDb, type TestDb } from "../../test/db.js";
import { type ActionRunUsageEvent, type QueuedUsage, USAGE_JOB_KIND } from "../../usage/events.js";
import { UsageOutboxRepository } from "./usage-outbox.js";

function job(
  eventId: string,
  credential = "cred-a",
  status: ActionRunUsageEvent["status"] = "success",
): NewJob {
  const event = {
    type: "action_run",
    eventId,
    kind: "routine",
    appId: null,
    trigger: "schedule",
    status,
    durationMs: 10,
    occurredAt: "2026-10-06T12:00:00.000Z",
  } satisfies ActionRunUsageEvent;
  return {
    id: eventId,
    kind: USAGE_JOB_KIND,
    payload: { event, credential } satisfies QueuedUsage,
    dedupId: `action_run:${eventId}`,
    runAt: 0,
    createdAt: Date.parse("2026-10-06T12:00:00Z"),
  };
}

const LEASE = 1_000;

describe("UsageOutboxRepository", () => {
  let testDb: TestDb;
  let repo: UsageOutboxRepository;

  beforeEach(() => {
    testDb = createTestDb();
    repo = new UsageOutboxRepository(testDb.db);
  });

  afterEach(() => {
    testDb.close();
  });

  const ids = async (credential = "cred-a") =>
    (await repo.peek(credential, 10)).map((entry) => entry.event.eventId);

  it("keeps the first event queued for a type and id", async () => {
    expect(await repo.insert(job("a", "cred-a", "success"))).toBe(true);
    expect(await repo.insert(job("a", "cred-a", "error"))).toBe(false);
    await repo.insert(job("b"));
    const queued = await repo.peek("cred-a", 10);
    expect(
      queued.map((entry) => [
        entry.event.eventId,
        entry.event.type === "action_run" ? entry.event.status : null,
      ]),
    ).toEqual([
      ["a", "success"],
      ["b", "success"],
    ]);
  });

  it("claims each due event once, in enqueue order", async () => {
    for (const id of ["a", "b", "c"]) await repo.insert(job(id));
    const first = await repo.claim(USAGE_JOB_KIND, 0, 2, LEASE);
    expect(first.map((claimed) => (claimed.payload as QueuedUsage).event.eventId)).toEqual([
      "a",
      "b",
    ]);
    const second = await repo.claim(USAGE_JOB_KIND, 0, 10, LEASE);
    expect(second.map((claimed) => (claimed.payload as QueuedUsage).event.eventId)).toEqual(["c"]);
  });

  it("deletes an event when its job ends, and keeps one that waits", async () => {
    for (const id of ["sent", "dropped", "waits"]) await repo.insert(job(id));
    const [sent, dropped, waits] = await repo.claim(USAGE_JOB_KIND, 0, 10, LEASE);
    await repo.settle(sent.id, sent.attempts, { state: "done", at: 0 });
    await repo.settle(dropped.id, dropped.attempts, { state: "dead", at: 0, error: "refused" });
    await repo.settle(waits.id, waits.attempts, {
      state: "pending",
      runAt: 60_000,
      error: null,
      countAttempt: false,
    });
    expect(await ids()).toEqual(["waits"]);
    expect(await repo.claim(USAGE_JOB_KIND, 59_999, 10, LEASE)).toEqual([]);
    expect(await repo.nextRunAt(USAGE_JOB_KIND)).toBe(60_000);
    const [again] = await repo.claim(USAGE_JOB_KIND, 60_000, 10, LEASE);
    expect(again.attempts).toBe(1);
  });

  it("refuses to settle a run whose lease ended and whose job another run took", async () => {
    await repo.insert(job("a"));
    const [stale] = await repo.claim(USAGE_JOB_KIND, 0, 10, LEASE);
    expect(await repo.releaseExpired(LEASE)).toBe(1);
    const [current] = await repo.claim(USAGE_JOB_KIND, LEASE, 10, 2 * LEASE);
    expect(await repo.settle(stale.id, stale.attempts, { state: "done", at: 0 })).toBe(false);
    expect(await ids()).toEqual(["a"]);
    expect(await repo.settle(current.id, current.attempts, { state: "done", at: 0 })).toBe(true);
    expect(await ids()).toEqual([]);
  });

  it("peeks only events queued under the given credential", async () => {
    await repo.insert(job("old-enrollment", "cred-a"));
    await repo.insert(job("new-enrollment", "cred-b"));
    expect(await ids("cred-b")).toEqual(["new-enrollment"]);
  });
});
