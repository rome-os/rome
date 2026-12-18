import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { context, ROOT_CONTEXT } from "@opentelemetry/api";
import { createHook } from "../hooks/app-started/index.js";
import type { AppStartedHookDeps, AppDbContext } from "@rome-os/app-runtime";
import type { Logger } from "@rome-os/app-runtime";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import {
  EMITTED_EVENTS_RING_CAP,
  EventsRepo,
  MAX_PUBLISH_ATTEMPTS,
  PUBLISH_CLAIM_LEASE_MS,
  publishRetryDelayMs,
} from "./events-repo.js";
import {
  pollOutbox,
  processGithubWebhook,
  processVerifiedWebhook,
  MAX_EVENT_AGE_MS,
  publishPendingEvents,
  type ResolveToolkitSlug,
  type RunAction,
} from "./process-webhook.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(__dirname, "../db/migrations");

function makeCtx(): { repo: EventsRepo; ctx: AppDbContext; close: () => void } {
  const sqlite = new Database(":memory:");
  const conn = drizzle(sqlite) as unknown as BetterSQLite3Database<Record<string, never>>;
  migrate(conn, {
    migrationsFolder: MIGRATIONS_DIR,
    migrationsTable: "__drizzle_migrations_app_connector",
  });
  const ctx: AppDbContext = {
    connection: conn,
    tablePrefix: "connector",
    tableName: (name: string) => `connector__${name}`,
  };
  return { repo: new EventsRepo(ctx), ctx, close: () => sqlite.close() };
}

function v3TriggerMessage(opts: {
  eventId: string;
  data: Record<string, unknown>;
  triggerSlug?: string;
}) {
  return {
    id: opts.eventId,
    timestamp: "2026-05-28T00:00:00.000Z",
    type: "composio.trigger.message",
    metadata: { trigger_slug: opts.triggerSlug ?? "GMAIL_NEW_GMAIL_MESSAGE" },
    data: opts.data,
  };
}

// A fixture resolver that maps a few known slugs to toolkits, including a
// multi-word toolkit (`microsoft_teams`) — exactly the case the old
// split-on-underscore heuristic broke on.
const toolkitFromFixture: Record<string, string> = {
  GMAIL_NEW_GMAIL_MESSAGE: "gmail",
  SLACK_RECEIVE_MESSAGE: "slack",
  MICROSOFT_TEAMS_NEW_MESSAGE: "microsoft_teams",
};
const fixtureResolver: ResolveToolkitSlug = async (slug) => toolkitFromFixture[slug] ?? null;

describe("processVerifiedWebhook", () => {
  let harness: ReturnType<typeof makeCtx>;

  beforeEach(() => {
    harness = makeCtx();
  });

  afterEach(() => {
    harness.close();
  });

  it("ignores non-trigger-message events (e.g. trigger.disabled)", async () => {
    const result = await processVerifiedWebhook(
      harness.repo,
      fixtureResolver,
      {
        id: "evt-d",
        type: "composio.trigger.disabled",
        metadata: { trigger_slug: "GMAIL_NEW_GMAIL_MESSAGE" },
        data: {},
      },
      "msg_d",
      new Date(),
    );
    expect(result.kind).toBe("ignored");
    if (result.kind === "ignored") expect(result.reason).toBe("not_a_trigger_message");
    expect(await harness.repo.listEvents({ limit: 10 })).toHaveLength(0);
  });

  it("ignores payloads missing trigger_slug", async () => {
    const result = await processVerifiedWebhook(
      harness.repo,
      fixtureResolver,
      { id: "evt-x", type: "composio.trigger.message", data: {} },
      "msg_x",
      new Date(),
    );
    expect(result.kind).toBe("ignored");
    if (result.kind === "ignored") expect(result.reason).toBe("missing_trigger_slug");
  });

  it("ignores trigger_slugs the resolver doesn't recognize", async () => {
    const result = await processVerifiedWebhook(
      harness.repo,
      fixtureResolver,
      v3TriggerMessage({ eventId: "evt-bad", data: {}, triggerSlug: "MYSTERY_SLUG" }),
      "msg_bad",
      new Date(),
    );
    expect(result.kind).toBe("ignored");
    if (result.kind === "ignored") expect(result.reason).toBe("unknown_trigger_slug");
  });

  it("derives provider/eventType/topic from resolver + slug and emits", async () => {
    const raw = v3TriggerMessage({ eventId: "evt-gm-1", data: { subject: "Hi" } });
    const result = await processVerifiedWebhook(
      harness.repo,
      fixtureResolver,
      raw,
      "msg_3",
      new Date("2026-05-28T00:00:00Z"),
    );
    expect(result.kind).toBe("emitted");
    if (result.kind === "emitted") {
      expect(result.topic).toBe("provider:event:gmail.gmail_new_gmail_message");
      expect(result.event.provider).toBe("gmail");
      expect(result.event.eventType).toBe("gmail_new_gmail_message");
      expect(result.event.eventId).toBe("evt-gm-1");
      expect(result.event.data).toEqual({ subject: "Hi" });
    }
    expect(await harness.repo.listEvents({ limit: 10 })).toHaveLength(1);
  });

  it("handles multi-word toolkit slugs that the old split-on-underscore heuristic broke", async () => {
    const result = await processVerifiedWebhook(
      harness.repo,
      fixtureResolver,
      v3TriggerMessage({
        eventId: "evt-msteams-1",
        data: {},
        triggerSlug: "MICROSOFT_TEAMS_NEW_MESSAGE",
      }),
      "msg_msteams",
      new Date("2026-05-28T00:00:00Z"),
    );
    expect(result.kind).toBe("emitted");
    if (result.kind === "emitted") {
      expect(result.event.provider).toBe("microsoft_teams");
      expect(result.topic).toBe("provider:event:microsoft_teams.microsoft_teams_new_message");
    }
  });

  it("propagates resolver errors so Composio retries (transient failure)", async () => {
    const failingResolver: ResolveToolkitSlug = async () => {
      throw new Error("upstream 503");
    };
    await expect(
      processVerifiedWebhook(
        harness.repo,
        failingResolver,
        v3TriggerMessage({ eventId: "evt-boom", data: {} }),
        "msg_boom",
        new Date(),
      ),
    ).rejects.toThrow(/upstream 503/);
  });

  it("dedups Composio retries on the same eventId", async () => {
    const raw = v3TriggerMessage({ eventId: "evt-dup", data: { subject: "Once" } });
    const first = await processVerifiedWebhook(
      harness.repo,
      fixtureResolver,
      raw,
      "msg_a",
      new Date(),
    );
    const second = await processVerifiedWebhook(
      harness.repo,
      fixtureResolver,
      raw,
      "msg_b",
      new Date(),
    );
    expect(first.kind).toBe("emitted");
    expect(second.kind).toBe("deduped");
    expect(await harness.repo.listEvents({ limit: 10 })).toHaveLength(1);
  });

  it("filters listEvents by topic", async () => {
    await processVerifiedWebhook(
      harness.repo,
      fixtureResolver,
      v3TriggerMessage({ eventId: "evt-a", data: {} }),
      "msg_gm",
      new Date("2026-05-28T00:00:00Z"),
    );
    await processVerifiedWebhook(
      harness.repo,
      fixtureResolver,
      v3TriggerMessage({
        eventId: "evt-b",
        data: {},
        triggerSlug: "SLACK_RECEIVE_MESSAGE",
      }),
      "msg_sl",
      new Date("2026-05-28T00:00:01Z"),
    );
    const gmailOnly = await harness.repo.listEvents({
      topic: "provider:event:gmail.gmail_new_gmail_message",
      limit: 10,
    });
    expect(gmailOnly).toHaveLength(1);
    expect(gmailOnly[0].eventId).toBe("evt-a");
  });
});

function recordingRunAction(): {
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  run: RunAction;
} {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const run: RunAction = async (name, args) => {
    calls.push({ name, args });
    return { status: "ok" };
  };
  return { calls, run };
}

function silentLog(): Logger & { error: ReturnType<typeof rs.fn>; warn: ReturnType<typeof rs.fn> } {
  return { debug: rs.fn(), info: rs.fn(), warn: rs.fn(), error: rs.fn() };
}

describe("publishPendingEvents", () => {
  let harness: ReturnType<typeof makeCtx>;
  const receivedAt = new Date();
  const at = (offsetMs: number) => new Date(receivedAt.getTime() + offsetMs);

  beforeEach(() => {
    harness = makeCtx();
  });

  afterEach(() => {
    harness.close();
  });

  async function store(eventId: string, at = receivedAt, data: Record<string, unknown> = {}) {
    return processVerifiedWebhook(
      harness.repo,
      fixtureResolver,
      v3TriggerMessage({ eventId, data }),
      `msg_${eventId}`,
      at,
    );
  }

  it("finishes the startup span and starts the retry loop outside its trace", async () => {
    const controller = new AbortController();
    const hook = createHook({
      appContext: { db: harness.ctx, log: silentLog() },
    } as unknown as AppStartedHookDeps);
    const event = {
      type: "app-started",
      version: 1,
      appId: "connector",
      appVersion: "0.13.1",
    } as const;
    const withContext = rs.spyOn(context, "with");
    try {
      expect(hook.onAppStarted(event)).toBeUndefined();
      expect(withContext).not.toHaveBeenCalled();
      expect(hook.onAppStarted(event, controller.signal)).toBeUndefined();
      expect(withContext).toHaveBeenCalledWith(ROOT_CONTEXT, expect.any(Function));
    } finally {
      controller.abort();
      withContext.mockRestore();
    }
  });

  it("retries a late legacy GitHub deposit after an empty startup and no further webhooks", async () => {
    const stop = new AbortController();
    const { run, calls } = recordingRunAction();
    let clock = receivedAt;
    let ticks = 0;
    await pollOutbox(
      harness.repo,
      run,
      silentLog(),
      stop.signal,
      () => clock,
      async (ms) => {
        clock = new Date(clock.getTime() + ms);
        if (++ticks === 1) {
          await processGithubWebhook(harness.repo, { action: "opened" }, "issues", "late", clock);
          await publishPendingEvents(
            harness.repo,
            async (name, args) => {
              await run(name, args);
              throw new Error("busy");
            },
            silentLog(),
            () => clock,
          );
        }
        if (calls.length === 2 || ticks > 4) stop.abort();
      },
    );
    expect(calls.map((c) => c.args.id)).toEqual(["late", "late"]);
  });

  it("stops while leased and resumes only with a fresh activation", async () => {
    const stop = new AbortController();
    await store("held");
    await harness.repo.claimNextUnpublished(receivedAt);
    const { run, calls } = recordingRunAction();
    let clock = receivedAt;
    await pollOutbox(
      harness.repo,
      run,
      silentLog(),
      stop.signal,
      () => clock,
      async () => {
        clock = at(PUBLISH_CLAIM_LEASE_MS);
        stop.abort();
      },
    );
    expect(calls).toHaveLength(0);
    const fresh = new AbortController();
    await pollOutbox(
      harness.repo,
      run,
      silentLog(),
      fresh.signal,
      () => clock,
      async () => fresh.abort(),
    );
    expect(calls.map((c) => c.args.id)).toEqual(["held"]);
  });

  it("allows disable to interrupt a backlog of expired rows", async () => {
    const stop = new AbortController();
    const log = silentLog();
    for (let n = 0; n < 65; n++) await store("old-" + n, at(-MAX_EVENT_AGE_MS - 60000));
    const { run, calls } = recordingRunAction();
    setImmediate(() => stop.abort());
    await publishPendingEvents(harness.repo, run, log, () => receivedAt, stop.signal);
    expect(stop.signal.aborted).toBe(true);
    expect(log.error).toHaveBeenCalledTimes(32);
    expect(await harness.repo.nextPending()).toBeNull();
    expect(calls).toEqual([]);
  });

  it("wakes when a lease ends just before expiry", async () => {
    const stop = new AbortController();
    const { run, calls } = recordingRunAction();
    await store("expiring", at(-MAX_EVENT_AGE_MS + 40000));
    await harness.repo.claimNextUnpublished(at(-PUBLISH_CLAIM_LEASE_MS + 10000));
    let clock = receivedAt;
    await pollOutbox(
      harness.repo,
      run,
      silentLog(),
      stop.signal,
      () => clock,
      async (ms) => {
        if (clock !== receivedAt) stop.abort();
        clock = new Date(clock.getTime() + ms);
      },
    );
    expect(calls.map((c) => c.args.id)).toEqual(["expiring"]);
  });

  it("notices a live publisher replacing a lease with a shorter retry", async () => {
    const stop = new AbortController();
    let clock = receivedAt;
    await store("leased", at(-MAX_EVENT_AGE_MS + 10 * 60000));
    await harness.repo.claimNextUnpublished(clock);
    const { run, calls } = recordingRunAction();
    await pollOutbox(
      harness.repo,
      run,
      silentLog(),
      stop.signal,
      () => clock,
      async (ms) => {
        if (calls.length) return stop.abort();
        await harness.repo.recordFailedPublish("leased", 1, at(60000));
        clock = new Date(clock.getTime() + ms);
      },
    );
    expect(calls.map((c) => c.args.id)).toEqual(["leased"]);
  });

  it("recovers a leased GitHub delivery and a failed retry with no new webhook", async () => {
    const stop = new AbortController();
    let clock = new Date(Math.floor(receivedAt.getTime() / 1000) * 1000);
    await harness.repo.insertEventIfAbsent({
      eventId: "delivery-1",
      provider: "github",
      eventType: "issues",
      topic: "provider:event:github.issues",
      receivedAt: clock,
      payloadJson: '{"number":42}',
    });
    await harness.repo.claimNextUnpublished(clock);
    const { calls, run } = recordingRunAction();
    const sleeps: number[] = [];
    const wait = async (ms: number) => {
      if (calls.length === 2) return stop.abort();
      sleeps.push(ms);
      if (sleeps.length > 16) throw new Error("unexpected wake");
      clock = new Date(clock.getTime() + ms);
    };
    await pollOutbox(
      harness.repo,
      async (name, args) => {
        await run(name, args);
        if (calls.length === 1) throw new Error("worker busy");
        return { status: "ok" };
      },
      silentLog(),
      stop.signal,
      () => clock,
      wait,
    );
    expect(sleeps.reduce((total, ms) => total + ms, 0)).toBe(
      PUBLISH_CLAIM_LEASE_MS + publishRetryDelayMs(1),
    );
    expect(calls.map((c) => c.args.id)).toEqual(["delivery-1", "delivery-1"]);
    const fresh = new AbortController();
    await pollOutbox(
      harness.repo,
      run,
      silentLog(),
      fresh.signal,
      () => clock,
      async () => fresh.abort(),
    );
    expect(calls).toHaveLength(2);
  });

  it("reuses the outbox identity when a publish response is lost", async () => {
    const { calls, run } = recordingRunAction();
    for (const [provider, eventType] of [
      ["google", "gmail_new_message"],
      ["microsoft", "outlook_new_message"],
      ["github", "issues"],
      ["linear", "linear_issue_created"],
    ]) {
      const topic = `provider:event:${provider}.${eventType}`;
      const messageId = "x".repeat(260);
      const eventId = `${provider}:box:${messageId}`;
      await harness.repo.insertEventIfAbsent({
        eventId,
        provider,
        eventType,
        topic,
        receivedAt,
        payloadJson: JSON.stringify({ number: 42 }),
      });
      await publishPendingEvents(
        harness.repo,
        async (name, args) => {
          await run(name, args);
          throw new Error("lost response");
        },
        silentLog(),
        () => receivedAt,
      );
      await publishPendingEvents(harness.repo, run, silentLog(), () => at(600000));
      const ids = calls.filter((c) => c.args.name === topic).map((c) => c.args.id);
      expect(ids).toEqual([eventId, eventId]);
    }
    expect(new Set(calls.map((call) => call.args.id)).size).toBe(4);
  });

  it("publishes a stored event under its topic once", async () => {
    await store("evt-pub", receivedAt, { number: 42 });
    const { calls, run } = recordingRunAction();

    await publishPendingEvents(harness.repo, run, silentLog());
    await publishPendingEvents(harness.repo, run, silentLog());

    expect(calls).toEqual([
      {
        name: "system:publish_event",
        args: {
          name: "provider:event:gmail.gmail_new_gmail_message",
          id: "evt-pub",
          source: "connector",
          payload: { number: 42, _deliveryId: "evt-pub" },
        },
      },
    ]);
  });

  it("does not republish a deduped retry (it must not re-fire the routine)", async () => {
    await store("evt-dup");
    const { calls, run } = recordingRunAction();
    await publishPendingEvents(harness.repo, run, silentLog());

    expect((await store("evt-dup")).kind).toBe("deduped");
    await publishPendingEvents(harness.repo, run, silentLog());

    expect(calls).toHaveLength(1);
  });

  it("publishes the oldest event first", async () => {
    await store("evt-late", at(2 * 60_000), { order: 2 });
    await store("evt-early", at(1 * 60_000), { order: 1 });
    const { calls, run } = recordingRunAction();

    await publishPendingEvents(harness.repo, run, silentLog());

    expect(calls.map((call) => call.args.payload)).toEqual([
      { order: 1, _deliveryId: "evt-early" },
      { order: 2, _deliveryId: "evt-late" },
    ]);
  });

  it("keeps a rejected id unpublished and drains the next valid event", async () => {
    const eventId = "x".repeat(4097);
    const publishedAt = new Date(Math.floor(at(2000).getTime() / 1000) * 1000);
    await store(eventId);
    await store("valid", at(1000));
    const log = silentLog();
    await publishPendingEvents(
      harness.repo,
      async (_, args) =>
        args.id === eventId ? { status: "error", error: "Invalid event id" } : { status: "ok" },
      log,
      () => publishedAt,
    );
    expect(await harness.repo.listEvents({ limit: 2 })).toMatchObject([
      { eventId: "valid", publishedAt },
      { eventId, publishedAt: null, publishAttempts: 1 },
    ]);
    expect(log.warn).toHaveBeenCalledWith(
      "event publish failed, will retry",
      expect.objectContaining({ error: "Invalid event id" }),
    );
  });

  const capacityError = async () => {
    throw new Error("Action worker capacity reached (max 8 live workers)");
  };

  it("retries a failed event only after its backoff, so a burst spends one attempt", async () => {
    await store("evt-retry");
    const log = silentLog();
    const failedAt = at(5 * 60_000);

    await publishPendingEvents(harness.repo, capacityError, log, () => failedAt);
    expect(log.warn).toHaveBeenCalledWith(
      "event publish failed, will retry",
      expect.objectContaining({ eventId: "evt-retry", attempts: 1 }),
    );

    // A burst of deliveries before the backoff ends leaves the event alone.
    const { calls, run } = recordingRunAction();
    for (let i = 0; i < MAX_PUBLISH_ATTEMPTS; i++) {
      await publishPendingEvents(harness.repo, run, log, () => failedAt);
    }
    expect(calls).toHaveLength(0);

    const due = new Date(failedAt.getTime() + publishRetryDelayMs(1));
    await publishPendingEvents(harness.repo, run, log, () => due);
    expect(calls).toHaveLength(1);
  });

  it("publishes each event once when two drains overlap", async () => {
    await store("evt-a", at(1 * 60_000));
    await store("evt-b", at(2 * 60_000));
    const { calls, run } = recordingRunAction();

    await Promise.all([
      publishPendingEvents(harness.repo, run, silentLog()),
      publishPendingEvents(harness.repo, run, silentLog()),
    ]);

    expect(calls).toHaveLength(2);
  });

  it("reclaims an event whose publisher died, without spending an attempt", async () => {
    await store("evt-orphan");
    let clock = at(5 * 60_000);
    // Fail up to the last attempt, then let the final publisher die mid-publish.
    for (let failures = 1; failures < MAX_PUBLISH_ATTEMPTS; failures++) {
      await publishPendingEvents(harness.repo, capacityError, silentLog(), () => clock);
      clock = new Date(clock.getTime() + publishRetryDelayMs(failures));
    }
    expect(await harness.repo.claimNextUnpublished(clock)).not.toBeNull();
    const { calls, run } = recordingRunAction();

    await publishPendingEvents(harness.repo, run, silentLog(), () => clock);
    expect(calls).toHaveLength(0);

    const lapsed = new Date(clock.getTime() + PUBLISH_CLAIM_LEASE_MS);
    await publishPendingEvents(harness.repo, run, silentLog(), () => lapsed);
    expect(calls).toHaveLength(1);
  });

  it("publishes a stored event with the same delivery id however often it is published", async () => {
    await store("evt-again", receivedAt, { response_status: "declined" });
    let clock = at(5 * 60_000);
    // The publisher dies mid-publish, and the event goes out again once its claim lapses.
    expect(await harness.repo.claimNextUnpublished(clock)).not.toBeNull();
    clock = new Date(clock.getTime() + PUBLISH_CLAIM_LEASE_MS);
    const { calls, run } = recordingRunAction();
    await publishPendingEvents(harness.repo, run, silentLog(), () => clock);
    expect(calls.map((call) => call.args.payload)).toEqual([
      { response_status: "declined", _deliveryId: "evt-again" },
    ]);
  });

  it("gives up on an event after the last attempt so it stops blocking the line", async () => {
    await store("evt-poison", at(1 * 60_000));
    const log = silentLog();
    let clock = at(5 * 60_000);
    for (let failures = 1; failures <= MAX_PUBLISH_ATTEMPTS; failures++) {
      await publishPendingEvents(harness.repo, capacityError, log, () => clock);
      clock = new Date(clock.getTime() + publishRetryDelayMs(failures));
    }
    expect(log.error).toHaveBeenCalledWith(
      "gave up publishing event to bus",
      expect.objectContaining({ eventId: "evt-poison", attempts: MAX_PUBLISH_ATTEMPTS }),
    );

    await store("evt-next", at(2 * 60_000));
    const { calls, run } = recordingRunAction();
    await publishPendingEvents(harness.repo, run, log, () => clock);
    expect(calls).toHaveLength(1);
  });

  it("abandons an owed event once it is too old to fire", async () => {
    await store("evt-stale");
    const log = silentLog();
    const { calls, run } = recordingRunAction();

    const later = new Date(receivedAt.getTime() + MAX_EVENT_AGE_MS + 60_000);
    await publishPendingEvents(harness.repo, run, log, () => later);

    expect(calls).toHaveLength(0);
    expect(log.error).toHaveBeenCalledWith(
      "gave up publishing event to bus",
      expect.objectContaining({ eventId: "evt-stale", reason: "expired" }),
    );
  });

  it("never prunes an event still owed a publish", async () => {
    await store("evt-owed", at(-60 * 60_000));
    for (let i = 0; i < EMITTED_EVENTS_RING_CAP; i++) {
      await store(`evt-${i}`, new Date(receivedAt.getTime() + i * 1000));
    }

    const ids = (await harness.repo.listEvents({ limit: EMITTED_EVENTS_RING_CAP + 1 })).map(
      (row) => row.eventId,
    );
    expect(ids).toContain("evt-owed");

    const { run } = recordingRunAction();
    await publishPendingEvents(harness.repo, run, silentLog(), () => receivedAt);
    await store("evt-newest", new Date(receivedAt.getTime() + 600_000));
    const after = (await harness.repo.listEvents({ limit: EMITTED_EVENTS_RING_CAP + 1 })).map(
      (row) => row.eventId,
    );
    expect(after).not.toContain("evt-owed");
    expect(after).toHaveLength(EMITTED_EVENTS_RING_CAP);
  });
});

describe("outbox migration", () => {
  it("marks events stored before the outbox as published, so the first drain re-fires none", async () => {
    // Apply the migrations that predate the outbox, store an event, then
    // apply the rest.
    const preOutbox = mkdtempSync(join(tmpdir(), "connector-migrations-"));
    try {
      cpSync(MIGRATIONS_DIR, preOutbox, { recursive: true });
      const journalPath = join(preOutbox, "meta", "_journal.json");
      const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: unknown[] };
      journal.entries = journal.entries.slice(0, 2);
      writeFileSync(journalPath, JSON.stringify(journal));

      const sqlite = new Database(":memory:");
      const conn = drizzle(sqlite) as unknown as BetterSQLite3Database<Record<string, never>>;
      const migrationsTable = "__drizzle_migrations_app_connector";
      migrate(conn, { migrationsFolder: preOutbox, migrationsTable });
      sqlite
        .prepare(
          "INSERT INTO connector__emitted_events (event_id, topic, provider, event_type, received_at, payload_json) VALUES ('evt-old', 't', 'github', 'push', 1779926976, '{}')",
        )
        .run();
      migrate(conn, { migrationsFolder: MIGRATIONS_DIR, migrationsTable });

      const repo = new EventsRepo({
        connection: conn,
        tablePrefix: "connector",
        tableName: (name: string) => `connector__${name}`,
      });
      const { calls, run } = recordingRunAction();
      await publishPendingEvents(repo, run, silentLog());
      expect(calls).toHaveLength(0);
      sqlite.close();
    } finally {
      rmSync(preOutbox, { recursive: true, force: true });
    }
  });
});

describe("processGithubWebhook", () => {
  let harness: ReturnType<typeof makeCtx>;

  beforeEach(() => {
    harness = makeCtx();
  });

  afterEach(() => {
    harness.close();
  });

  it("emits github.<event> with provider github, the delivery GUID as id, and the body as data", async () => {
    const result = await processGithubWebhook(
      harness.repo,
      { action: "opened", number: 12 },
      "pull_request",
      "delivery-guid-1",
      new Date("2026-06-26T00:00:00Z"),
    );
    expect(result.kind).toBe("emitted");
    if (result.kind === "emitted") {
      expect(result.topic).toBe("provider:event:github.pull_request");
      expect(result.event.provider).toBe("github");
      expect(result.event.eventType).toBe("pull_request");
      expect(result.event.eventId).toBe("delivery-guid-1");
      expect(result.event.data).toEqual({ action: "opened", number: 12 });
    }
    expect(await harness.repo.listEvents({ limit: 10 })).toHaveLength(1);
  });

  it("dedups GitHub redeliveries on the same X-GitHub-Delivery GUID", async () => {
    const first = await processGithubWebhook(
      harness.repo,
      { ref: "refs/heads/main" },
      "push",
      "delivery-guid-dup",
      new Date(),
    );
    const second = await processGithubWebhook(
      harness.repo,
      { ref: "refs/heads/main" },
      "push",
      "delivery-guid-dup",
      new Date(),
    );
    expect(first.kind).toBe("emitted");
    expect(second.kind).toBe("deduped");
    expect(await harness.repo.listEvents({ limit: 10 })).toHaveLength(1);
  });

  it("publishes an emitted github event to publish_event under its topic", async () => {
    await processGithubWebhook(
      harness.repo,
      { action: "labeled" },
      "issues",
      "delivery-guid-2",
      new Date(),
    );
    const { calls, run } = recordingRunAction();
    await publishPendingEvents(harness.repo, run, silentLog());
    expect(calls).toEqual([
      {
        name: "system:publish_event",
        args: {
          name: "provider:event:github.issues",
          id: "delivery-guid-2",
          source: "connector",
          payload: { action: "labeled" },
        },
      },
    ]);
  });
});
