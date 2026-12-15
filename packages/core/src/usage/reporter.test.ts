import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { DurableJobs } from "@rome-os/libs/durable";
import { ManualTime } from "@rome-os/libs/durable/testing";
import { ActionExecutionsRepository } from "../apps/repositories/action-executions.js";
import { SettingsRepository } from "../db/repositories/settings.js";
import { UsageOutboxRepository } from "../db/repositories/usage-outbox.js";
import { createTestDb, type TestDb } from "../test/db.js";
import type { UsageAttributionResolver } from "./attribution.js";
import type { UsageEvent } from "./events.js";
import {
  ACTION_RUN_CURSOR_KEY,
  credentialFingerprint,
  UsageReporter,
  usageQueue,
  type RomeCloudAccess,
} from "./reporter.js";

const accessFor = (credentialId: string): RomeCloudAccess => ({
  credentialId,
  bearer: async () => credentialId,
  origin: "https://rome.example",
});
const ACCESS = accessFor("romeinst_test");
// Signing in again mints a new credential, which Rome Cloud treats as a new
// instance.
const REENROLLED = accessFor("romeinst_reenrolled");
const CREDENTIAL = credentialFingerprint(ACCESS.credentialId);
const attribution: Pick<UsageAttributionResolver, "forActionRun"> = {
  forActionRun: async (row) =>
    row.initiator?.startsWith("routine:")
      ? { kind: "routine", appId: null, trigger: "schedule" }
      : row.initiator?.startsWith("app:")
        ? { kind: "app", appId: "@rome/news", trigger: row.actor ? "user" : "background" }
        : null,
};

function turn(eventId: string): UsageEvent {
  return {
    type: "turn",
    eventId,
    kind: "chat",
    appId: null,
    trigger: "user",
    status: "completed",
    provider: "openai",
    model: "gpt-6-sol",
    loginKind: "api_credential",
    providerTurnId: null,
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    estimatedCostMicros: null,
    durationMs: 1,
    occurredAt: "2026-10-06T12:00:00.000Z",
  };
}

describe("UsageReporter", () => {
  let testDb: TestDb;
  let store: UsageOutboxRepository;
  let jobs: DurableJobs;
  let outbox: ReturnType<typeof usageQueue>;
  let executions: ActionExecutionsRepository;
  let settings: SettingsRepository;
  let now: Date;
  let access: RomeCloudAccess | null;
  let requests: Array<{ url: string; authorization: string | null; events: UsageEvent[] }>;
  let respond: () => Response;

  function reporter() {
    return new UsageReporter({
      jobs,
      executions,
      settings,
      attribution,
      access: () => access,
      now: () => now,
      fetch: (async (url: URL, init: RequestInit) => {
        const headers = new Headers(init.headers);
        requests.push({
          url: String(url),
          authorization: headers.get("authorization"),
          events: (JSON.parse(String(init.body)) as { events: UsageEvent[] }).events,
        });
        return respond();
      }) as typeof fetch,
    });
  }

  async function finishedRoot(
    id: string,
    actionName: string,
    initiator: string,
    at: Date,
    rootExecutionId = id,
  ) {
    await executions.create({
      id,
      rootExecutionId,
      actionName,
      status: "success",
      initiator,
      durationMs: 25,
      startedAt: new Date(at.getTime() - 1000),
      finishedAt: at,
    });
  }

  /** Event ids still waiting to be sent under the first credential. */
  async function queued(): Promise<string[]> {
    return (await store.peek(CREDENTIAL, 1000)).map((entry) => entry.event.eventId);
  }

  /** Enqueues as if at `at`, so the job's age is measured from then. */
  async function enqueueAt(event: UsageEvent, credential: string, at: Date) {
    const current = now;
    now = at;
    await outbox.enqueue(event, credential);
    now = current;
  }

  // Moves the clock past the wait for an event that could not be sent.
  function afterRetryWait() {
    now = new Date(now.getTime() + 60_000);
  }

  beforeEach(() => {
    testDb = createTestDb();
    store = new UsageOutboxRepository(testDb.db);
    // Never advanced: jobs run only when a tick asks for them.
    jobs = new DurableJobs({
      store,
      clock: { now: () => now.getTime() },
      wakeup: new ManualTime(),
    });
    outbox = usageQueue(jobs);
    executions = new ActionExecutionsRepository(testDb.db);
    settings = new SettingsRepository(testDb.db);
    now = new Date("2026-10-06T12:00:00.000Z");
    access = ACCESS;
    requests = [];
    respond = () => Response.json({ accepted: 1, duplicates: 0, rejected: [] });
  });

  afterEach(() => {
    testDb.close();
  });

  it("starts the action-run cursor at the first pass without reporting history", async () => {
    await finishedRoot(
      "old-run",
      "news.digest",
      "routine:Digest",
      new Date("2026-10-01T00:00:00Z"),
    );
    await reporter().tick();
    expect(requests).toEqual([]);
    expect(await settings.get(ACTION_RUN_CURSOR_KEY)).toMatchObject({
      finishedAt: "2026-10-06T12:00:01.000Z",
      id: "",
    });
  });

  it("queues and ships finished routine and app runs, skipping core work and recent rows", async () => {
    const r = reporter();
    await r.tick();
    // The routine engine roots its chain at the routine run, not the execution.
    await finishedRoot(
      "routine-run",
      "core.memory",
      "routine:Digest",
      new Date("2026-10-06T12:00:30Z"),
      "routine-run-root",
    );
    await finishedRoot("app-run", "news.digest", "app:news", new Date("2026-10-06T12:00:40Z"));
    await finishedRoot("core-run", "core.memory", "agent:main", new Date("2026-10-06T12:00:45Z"));
    await finishedRoot("too-recent", "news.digest", "app:news", new Date("2026-10-06T12:00:55Z"));
    await executions.create({
      id: "nested",
      rootExecutionId: "app-run",
      parentId: "app-run",
      actionName: "news.fetch",
      status: "success",
      initiator: "app:news",
      finishedAt: new Date("2026-10-06T12:00:41Z"),
    });
    now = new Date("2026-10-06T12:01:00.000Z");
    await r.tick();

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://rome.example/v1/usage/events");
    expect(requests[0].authorization).toBe("Bearer romeinst_test");
    expect(requests[0].events).toEqual([
      {
        type: "action_run",
        eventId: "routine-run",
        kind: "routine",
        appId: null,
        trigger: "schedule",
        status: "success",
        durationMs: 25,
        occurredAt: "2026-10-06T12:00:30.000Z",
      },
      {
        type: "action_run",
        eventId: "app-run",
        kind: "app",
        appId: "@rome/news",
        trigger: "background",
        status: "success",
        durationMs: 25,
        occurredAt: "2026-10-06T12:00:40.000Z",
      },
    ]);
    expect(await queued()).toEqual([]);

    now = new Date("2026-10-06T12:02:00.000Z");
    await r.tick();
    expect(requests[1].events.map((event) => event.eventId)).toEqual(["too-recent"]);
  });

  it("ships nothing while signed out, and nothing from that period after signing in again", async () => {
    const r = reporter();
    await r.tick();
    access = null;
    await outbox.enqueue(turn("turn-1"), CREDENTIAL);
    await finishedRoot(
      "signed-out-run",
      "news.digest",
      "app:news",
      new Date("2026-10-06T12:00:30Z"),
    );
    now = new Date("2026-10-06T12:01:00.000Z");
    await r.tick();
    expect(requests).toEqual([]);
    expect(await queued()).toEqual(["turn-1"]);

    access = REENROLLED;
    afterRetryWait();
    await r.tick();
    expect(requests).toEqual([]);
    expect(await queued()).toEqual([]);
  });

  it("does not report a run that finished signed out inside the sweep lag once the instance signs in", async () => {
    const r = reporter();
    await r.tick();
    access = null;
    await finishedRoot("lagged-run", "news.digest", "app:news", new Date("2026-10-06T12:00:55Z"));
    now = new Date("2026-10-06T12:01:00.000Z");
    await r.tick();

    access = REENROLLED;
    now = new Date("2026-10-06T12:02:00.000Z");
    await r.tick();
    await finishedRoot(
      "signed-in-run",
      "news.digest",
      "app:news",
      new Date("2026-10-06T12:02:30Z"),
    );
    now = new Date("2026-10-06T12:03:00.000Z");
    await r.tick();

    expect(requests.map((request) => request.events.map((event) => event.eventId))).toEqual([
      ["signed-in-run"],
    ]);
  });

  it("does not report a run that finished signed out in the same second as the sign-in sweep", async () => {
    const r = reporter();
    access = null;
    await r.tick();
    // finished_at is stored in whole seconds, so this run compares equal to a
    // cursor anywhere in 12:00:00.
    await finishedRoot(
      "same-second",
      "news.digest",
      "app:news",
      new Date("2026-10-06T12:00:00.100Z"),
    );
    access = ACCESS;
    now = new Date("2026-10-06T12:00:00.500Z");
    await r.tick();
    now = new Date("2026-10-06T12:01:00.000Z");
    await r.tick();

    expect(requests).toEqual([]);
  });

  it("ships each event only under the credential it was recorded under", async () => {
    const r = reporter();
    await r.tick();
    await outbox.enqueue(turn("old-enrollment"), CREDENTIAL);
    // Re-enrolled between ticks, and a turn ended under the new credential
    // before the next tick saw the change.
    access = REENROLLED;
    await outbox.enqueue(turn("new-enrollment"), credentialFingerprint(REENROLLED.credentialId));
    await finishedRoot(
      "between-ticks",
      "news.digest",
      "app:news",
      new Date("2026-10-06T12:00:30Z"),
    );
    now = new Date("2026-10-06T12:01:00.000Z");
    await r.tick();
    await finishedRoot(
      "signed-in-run",
      "news.digest",
      "app:news",
      new Date("2026-10-06T12:01:30Z"),
    );
    now = new Date("2026-10-06T12:02:00.000Z");
    await r.tick();

    expect(
      requests.map((request) => [
        request.authorization,
        request.events.map((event) => event.eventId),
      ]),
    ).toEqual([
      ["Bearer romeinst_reenrolled", ["new-enrollment"]],
      ["Bearer romeinst_reenrolled", ["signed-in-run"]],
    ]);
    expect(await queued()).toEqual([]);
  });

  it("does not send the rest of a pass under a credential that changed mid-pass", async () => {
    const r = reporter();
    await r.tick();
    for (let i = 0; i < 201; i++) await outbox.enqueue(turn(`turn-${i}`), CREDENTIAL);
    respond = () => {
      access = REENROLLED;
      return Response.json({ accepted: 200, duplicates: 0, rejected: [] });
    };
    await r.tick();

    expect(requests.map((request) => [request.authorization, request.events.length])).toEqual([
      ["Bearer romeinst_test", 200],
    ]);
    expect(await queued()).toEqual([]);
  });

  it("starts the cursor when the reporter starts, not at the first interval", async () => {
    const r = reporter();
    r.start();
    await r.stop();
    await finishedRoot("early-run", "news.digest", "app:news", new Date("2026-10-06T12:00:20Z"));
    now = new Date("2026-10-06T12:01:00.000Z");
    await r.tick();

    expect(requests.map((request) => request.events.map((event) => event.eventId))).toEqual([
      ["early-run"],
    ]);
  });

  it("retries after an outage, a rate limit, or a missing route, and drops a refused batch", async () => {
    const r = reporter();
    await outbox.enqueue(turn("turn-1"), CREDENTIAL);
    for (const status of [503, 429, 404, 401]) {
      respond = () => new Response("", { status });
      await r.tick();
      expect(await queued()).toEqual(["turn-1"]);
      afterRetryWait();
    }
    respond = () => Response.json({ error: "invalid_request" }, { status: 400 });
    await r.tick();
    expect(requests).toHaveLength(5);
    expect(await queued()).toEqual([]);
  });

  it("treats every event in a 200 response as delivered, rejected ones included", async () => {
    const r = reporter();
    await outbox.enqueue(turn("turn-1"), CREDENTIAL);
    await outbox.enqueue(turn("turn-2"), CREDENTIAL);
    respond = () =>
      Response.json({
        accepted: 1,
        duplicates: 0,
        rejected: [{ index: 1, eventId: "turn-2", error: "kind: invalid" }],
      });
    await r.tick();
    expect(await queued()).toEqual([]);
  });

  it("drops queued events past retention", async () => {
    await enqueueAt(turn("stale"), CREDENTIAL, new Date("2026-08-01T00:00:00Z"));
    await reporter().tick();
    expect(requests).toEqual([]);
    expect(await queued()).toEqual([]);
  });

  it("waits while signed out without counting the wait as a failed attempt", async () => {
    const r = reporter();
    await outbox.enqueue(turn("turn-1"), CREDENTIAL);
    access = null;
    for (let i = 0; i < 12; i++) {
      await r.tick();
      afterRetryWait();
    }
    access = ACCESS;
    await r.tick();
    expect(requests.map((request) => request.events.map((event) => event.eventId))).toEqual([
      ["turn-1"],
    ]);
  });

  it("does not queue the same event twice", async () => {
    await outbox.enqueue(turn("turn-1"), CREDENTIAL);
    await outbox.enqueue(turn("turn-1"), CREDENTIAL);
    expect(await queued()).toEqual(["turn-1"]);
  });

  it("sends events queued before a restart", async () => {
    await outbox.enqueue(turn("before-restart"), CREDENTIAL);
    // A new process: a new store and job runner over the same database.
    store = new UsageOutboxRepository(testDb.db);
    jobs = new DurableJobs({
      store,
      clock: { now: () => now.getTime() },
      wakeup: new ManualTime(),
    });
    await reporter().tick();
    expect(requests.map((request) => request.events.map((event) => event.eventId))).toEqual([
      ["before-restart"],
    ]);
    expect(await queued()).toEqual([]);
  });
});
