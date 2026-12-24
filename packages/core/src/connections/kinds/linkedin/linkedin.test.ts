import { describe, expect, it, type Mock, rs } from "@rstest/core";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import {
  LinkedInInboxPoller,
  threadNeedsSnapshot,
  type LinkedInPollerOptions,
} from "./linkedin.js";
import { OpencliAuthError, type OpencliResult } from "./linkedin-cli.js";
import { fakeOpencli, settled } from "./test-fakes.js";
import { createTestDb } from "../../../test/db.js";
import { LinkedInStoreRepository } from "../../../db/repositories/linkedin-store.js";
import type {
  LinkedInMessageInput,
  LinkedInParticipantInput,
  LinkedInParticipantProfileSyncState,
  LinkedInSyncSink,
  LinkedInThreadCursor,
  LinkedInThreadInput,
  LinkedInThreadParticipantInput,
} from "./linkedin-sync.js";

const MIN_INTERVAL_MS = 15 * 60_000;
const MAX_INTERVAL_MS = 30 * 60_000;
const STARTUP_RETRY_MS = 30_000;

function ok(payload: unknown): OpencliResult {
  return { code: 0, stdout: JSON.stringify(payload), stderr: "" };
}

function inboxRow(threadId: string, timestamp: string, preview = "hello") {
  return {
    thread_url: `https://www.linkedin.com/messaging/thread/${threadId}/`,
    thread_id: threadId,
    person_name: "Ada",
    last_message_preview: preview,
    unread: false,
    timestamp,
  };
}

function snapshotRow(threadId: string, messageId: string) {
  return {
    thread_id: threadId,
    conversation_name: "Ada",
    conversation_title: "",
    conversation_is_group: false,
    participant_count: 2,
    message_id: messageId,
    sent_at: "2026-08-19T20:00:00.000Z",
    sender_name: "Ada",
    sender_is_self: false,
    text: "hello",
  };
}

class FakeSink implements LinkedInSyncSink {
  threads: LinkedInThreadInput[] = [];
  messages: LinkedInMessageInput[] = [];
  synced: string[] = [];
  syncedMeta = new Map<string, { isGroup?: boolean | null; conversationTitle?: string | null }>();
  cursors = new Map<string, LinkedInThreadCursor>();

  async findReplyTarget(): Promise<null> {
    return null;
  }
  async upsertThreads(threads: LinkedInThreadInput[]): Promise<void> {
    this.threads.push(...threads);
  }
  async upsertMessages(messages: LinkedInMessageInput[]): Promise<void> {
    this.messages.push(...messages);
  }
  async getThreadCursors(threadIds: string[]): Promise<Map<string, LinkedInThreadCursor>> {
    const out = new Map<string, LinkedInThreadCursor>();
    for (const id of threadIds) {
      const cursor = this.cursors.get(id);
      if (cursor) out.set(id, cursor);
    }
    return out;
  }
  async markThreadSynced(
    threadId: string,
    opts: { conversationTitle?: string | null; isGroup?: boolean | null },
  ): Promise<void> {
    this.synced.push(threadId);
    this.syncedMeta.set(threadId, opts);
  }
}

function participantRow(threadId: string, participantId: string, overrides = {}) {
  return {
    thread_url: `https://www.linkedin.com/messaging/thread/${threadId}/`,
    thread_id: threadId,
    participant_index: 1,
    participant_count: 2,
    participant_id: participantId,
    name: "Ada",
    headline: "Engineer",
    type: "member",
    is_self: false,
    profile_url: `https://www.linkedin.com/in/${participantId}/`,
    ...overrides,
  };
}

/** A sink that can hold membership, unlike {@link FakeSink}. */
class ParticipantSink extends FakeSink {
  participantSets = new Map<string, LinkedInThreadParticipantInput[]>();
  participantWrites: string[] = [];
  profileStates = new Map<string, LinkedInParticipantProfileSyncState>();
  profileWrites: LinkedInParticipantInput[] = [];
  profileFailures = new Map<string, Error>();
  backfills = 0;

  async replaceThreadParticipantMembership(
    threadId: string,
    participants: LinkedInThreadParticipantInput[],
  ): Promise<void> {
    this.participantWrites.push(threadId);
    this.participantSets.set(threadId, participants);
  }

  async getParticipantProfileSyncStates(
    participantIds: string[],
  ): Promise<Map<string, LinkedInParticipantProfileSyncState>> {
    return new Map(
      participantIds.flatMap((id) => {
        const state = this.profileStates.get(id);
        return state ? [[id, state] as const] : [];
      }),
    );
  }

  async upsertParticipantProfile(participant: LinkedInParticipantInput): Promise<void> {
    const failure = this.profileFailures.get(participant.participantId);
    if (failure) throw failure;
    this.profileWrites.push(participant);
    this.profileStates.set(participant.participantId, {
      participantId: participant.participantId,
      lastSuccessfulSyncAt: new Date(),
      profileSyncFailureCount: 0,
      profileSyncRetryAt: null,
    });
  }

  async recordParticipantProfileSyncFailure(
    participant: LinkedInThreadParticipantInput,
    failureCount: number,
    retryAt: Date,
  ): Promise<void> {
    const previous = this.profileStates.get(participant.participantId);
    this.profileStates.set(participant.participantId, {
      participantId: participant.participantId,
      lastSuccessfulSyncAt: previous?.lastSuccessfulSyncAt ?? null,
      profileSyncFailureCount: failureCount,
      profileSyncRetryAt: retryAt,
    });
  }

  async backfillParticipantsFromMessages(): Promise<void> {
    this.backfills++;
  }
}

function makePoller(
  sink: LinkedInSyncSink,
  answer: Parameters<typeof fakeOpencli>[0],
  overrides: Partial<LinkedInPollerOptions> = {},
) {
  return new LinkedInInboxPoller({
    sink,
    run: fakeOpencli(answer),
    minIntervalMs: MIN_INTERVAL_MS,
    maxIntervalMs: MAX_INTERVAL_MS,
    ...overrides,
  });
}

const poll = (poller: LinkedInInboxPoller) => Effect.runPromise(poller.pollOnce);

/** Runs `test` while `poller` polls, on a clock only `TestClock.adjust` moves. */
function whilePolling(
  poller: LinkedInInboxPoller,
  test: (onSignedOut: Mock) => Effect.Effect<void>,
) {
  const onSignedOut = rs.fn();
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.forkScoped(poller.run(onSignedOut));
      yield* settled;
      yield* test(onSignedOut);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
}

/** Moves the clock on by `ms`, letting the poll it starts finish. */
const advance = (ms: number) => Effect.andThen(TestClock.adjust(ms), settled);

describe("threadNeedsSnapshot", () => {
  const row = {
    rank: 1,
    threadId: "t1",
    threadUrl: "https://x/",
    personName: null,
    lastMessagePreview: "hello",
    unread: false,
    counterpartyType: null,
    category: null,
    lastMessageAt: new Date("2026-08-19T20:00:00Z"),
  };
  const cursor = {
    threadId: "t1",
    lastMessageAt: new Date("2026-08-19T20:00:00Z"),
    lastMessagePreview: "hello",
    lastSyncedAt: new Date("2026-08-19T20:01:00Z"),
    participantsLastReadAt: null,
  };

  it("is stale when never seen or never snapshotted", () => {
    expect(threadNeedsSnapshot(row, undefined)).toBe(true);
    expect(threadNeedsSnapshot(row, { ...cursor, lastSyncedAt: null })).toBe(true);
  });

  it("is fresh when the listing timestamp matches the watermark", () => {
    expect(threadNeedsSnapshot(row, cursor)).toBe(false);
  });

  it("is stale when the listing timestamp moved", () => {
    const moved = { ...row, lastMessageAt: new Date("2026-08-19T21:00:00Z") };
    expect(threadNeedsSnapshot(moved, cursor)).toBe(true);
  });

  it("falls back to the preview when the listing has no timestamp", () => {
    const noTs = { ...row, lastMessageAt: null };
    expect(threadNeedsSnapshot(noTs, cursor)).toBe(false);
    expect(threadNeedsSnapshot({ ...noTs, lastMessagePreview: "new msg" }, cursor)).toBe(true);
  });
});

describe("LinkedInInboxPoller.pollOnce", () => {
  it("snapshots a new thread and records its messages", async () => {
    const sink = new FakeSink();
    const run = rs.fn(async (args: string[]) => {
      if (args[1] === "inbox") return ok([inboxRow("t1", "2026-08-19T20:00:00.000Z")]);
      return ok([snapshotRow("t1", "m1"), snapshotRow("t1", "m2")]);
    });
    const poller = makePoller(sink, run);

    await poll(poller);

    expect(sink.threads.map((t) => t.threadId)).toEqual(["t1"]);
    expect(sink.messages.map((m) => m.messageId)).toEqual(["m1", "m2"]);
    expect(sink.synced).toEqual(["t1"]);
    // The snapshot's group verdict reaches the watermark write: a 1:1 thread
    // records isGroup false, and its display-ladder conversation_name (the
    // counterparty's name) never lands as a title. Its participant count does
    // not: the count is derived from the membership the participant read
    // stores, so a scalar copied from here could only disagree with it.
    expect(sink.syncedMeta.get("t1")).toEqual({
      conversationTitle: null,
      isGroup: false,
    });
  });

  it("skips threads whose watermark has not moved", async () => {
    const sink = new FakeSink();
    sink.cursors.set("t1", {
      threadId: "t1",
      lastMessageAt: new Date("2026-08-19T20:00:00.000Z"),
      lastMessagePreview: "hello",
      lastSyncedAt: new Date(),
      participantsLastReadAt: null,
    });
    const run = rs.fn(async (args: string[]) => {
      if (args[1] === "inbox") return ok([inboxRow("t1", "2026-08-19T20:00:00.000Z")]);
      throw new Error("thread-snapshot must not run for a fresh thread");
    });
    const poller = makePoller(sink, run);

    await poll(poller);

    expect(sink.synced).toEqual([]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("caps snapshots per tick, most recent threads first", async () => {
    const sink = new FakeSink();
    const snapshotted: string[] = [];
    const run = rs.fn(async (args: string[]) => {
      if (args[1] === "inbox") {
        return ok([
          { ...inboxRow("t1", "2026-08-19T20:00:00.000Z"), rank: 1 },
          { ...inboxRow("t2", "2026-08-19T19:00:00.000Z"), rank: 2 },
          { ...inboxRow("t3", "2026-08-19T18:00:00.000Z"), rank: 3 },
        ]);
      }
      const threadUrl = args[args.indexOf("--thread-url") + 1];
      const threadId = threadUrl.split("/thread/")[1].replace("/", "");
      snapshotted.push(threadId);
      return ok([snapshotRow(threadId, `${threadId}-m1`)]);
    });
    const poller = makePoller(sink, run, { maxSnapshotsPerTick: 2 });

    await poll(poller);

    expect(snapshotted).toEqual(["t1", "t2"]);
    expect(sink.synced).toEqual(["t1", "t2"]);
  });
});

describe("LinkedInInboxPoller participant sync", () => {
  /** inbox → snapshot → thread-participants, with the participant payload swappable. */
  function participantRun(payloads: () => unknown[]) {
    return rs.fn(async (args: string[]) => {
      if (args[1] === "inbox") return ok([inboxRow("t1", "2026-08-19T20:00:00.000Z")]);
      if (args[1] === "thread-participants") return ok(payloads());
      return ok([snapshotRow("t1", "m1")]);
    });
  }

  it("stores a polled thread's participants, readable after the tick", async () => {
    const sink = new ParticipantSink();
    const run = participantRun(() => [
      participantRow("t1", "ACoAAAda0001"),
      participantRow("t1", "ACoAASelf0003", {
        participant_index: 2,
        name: "Jane Doe",
        is_self: true,
      }),
    ]);

    await poll(makePoller(sink, run));

    expect(run).toHaveBeenCalledWith([
      "linkedin",
      "thread-participants",
      "--thread-url",
      inboxRow("t1", "").thread_url,
    ]);
    expect(sink.participantSets.get("t1")).toEqual([
      { participantId: "ACoAAAda0001", isSelf: false },
      { participantId: "ACoAASelf0003", isSelf: true },
    ]);
    expect(sink.profileWrites).toEqual([
      {
        participantId: "ACoAAAda0001",
        name: "Ada",
        headline: "Engineer",
        profileUrl: "https://www.linkedin.com/in/ACoAAAda0001/",
        type: "member",
        isSelf: false,
      },
      {
        participantId: "ACoAASelf0003",
        name: "Jane Doe",
        headline: "Engineer",
        profileUrl: "https://www.linkedin.com/in/ACoAASelf0003/",
        type: "member",
        isSelf: true,
      },
    ]);
  });

  it("stores a participant who has sent no message in the thread", async () => {
    const sink = new ParticipantSink();
    // The snapshot only proves m1's sender; the participant read names a
    // second member who has never posted.
    const run = participantRun(() => [
      participantRow("t1", "ACoAAAda0001"),
      participantRow("t1", "ACoAALurk0002", { participant_index: 2, name: "Quiet One" }),
    ]);

    await poll(makePoller(sink, run));

    expect(sink.messages.map((m) => m.messageId)).toEqual(["m1"]);
    expect(sink.participantSets.get("t1")?.map((p) => p.participantId)).toEqual([
      "ACoAAAda0001",
      "ACoAALurk0002",
    ]);
  });

  it("a re-poll of a thread whose membership changed stores the latest read", async () => {
    const sink = new ParticipantSink();
    let members = [
      participantRow("t1", "ACoAAAda0001"),
      participantRow("t1", "ACoAAGrace002", { participant_index: 2 }),
    ];
    const run = participantRun(() => members);
    const poller = makePoller(sink, run, { membershipRefreshIntervalMs: 0 });

    await poll(poller);
    // Grace left, someone new joined; the thread is stale again next tick.
    members = [
      participantRow("t1", "ACoAAAda0001"),
      participantRow("t1", "ACoAANew00004", { participant_index: 2 }),
    ];
    await poll(poller);

    expect(sink.participantWrites).toEqual(["t1", "t1"]);
    expect(sink.participantSets.get("t1")?.map((p) => p.participantId)).toEqual([
      "ACoAAAda0001",
      "ACoAANew00004",
    ]);
  });

  it("does not re-read recent membership when a thread changes", async () => {
    const sink = new ParticipantSink();
    sink.cursors.set("t1", {
      threadId: "t1",
      lastMessageAt: new Date("2026-08-19T19:00:00.000Z"),
      lastMessagePreview: "old",
      lastSyncedAt: new Date("2026-08-19T19:01:00.000Z"),
      participantsLastReadAt: new Date(),
    });
    const run = participantRun(() => [participantRow("t1", "ACoAAAda0001")]);

    await poll(makePoller(sink, run));

    expect(run.mock.calls.map((c) => c[0][1])).toEqual(["inbox", "thread-snapshot"]);
    expect(sink.participantWrites).toEqual([]);
  });

  it("refreshes membership after its check expires", async () => {
    const sink = new ParticipantSink();
    sink.cursors.set("t1", {
      threadId: "t1",
      lastMessageAt: new Date("2026-08-19T19:00:00.000Z"),
      lastMessagePreview: "old",
      lastSyncedAt: new Date("2026-08-19T19:01:00.000Z"),
      participantsLastReadAt: new Date(0),
    });
    const run = participantRun(() => [participantRow("t1", "ACoAAAda0001")]);

    await poll(makePoller(sink, run));

    expect(run.mock.calls.map((c) => c[0][1])).toEqual([
      "inbox",
      "thread-snapshot",
      "thread-participants",
    ]);
    expect(sink.participantWrites).toEqual(["t1"]);
  });

  it("reuses one recent profile across authoritative reads of different threads", async () => {
    const sink = new ParticipantSink();
    const run = rs.fn(async (args: string[]) => {
      if (args[1] === "inbox") {
        return ok([
          inboxRow("t1", "2026-08-19T20:00:00.000Z"),
          inboxRow("t2", "2026-08-19T19:00:00.000Z"),
        ]);
      }
      const threadId = args.join(" ").includes("/t2/") ? "t2" : "t1";
      if (args[1] === "thread-participants") {
        return ok([participantRow(threadId, "ACoAAAda0001")]);
      }
      return ok([snapshotRow(threadId, `m-${threadId}`)]);
    });

    await poll(makePoller(sink, run, { membershipRefreshIntervalMs: 0 }));

    expect(sink.participantWrites).toEqual(["t1", "t2"]);
    expect(run.mock.calls.filter((call) => call[0][1] === "thread-participants")).toHaveLength(2);
    expect(sink.profileWrites.map((profile) => profile.participantId)).toEqual(["ACoAAAda0001"]);
  });

  it("refreshes membership even when every returned profile is recent", async () => {
    const sink = new ParticipantSink();
    sink.profileStates.set("ACoAAAda0001", {
      participantId: "ACoAAAda0001",
      lastSuccessfulSyncAt: new Date(),
      profileSyncFailureCount: 0,
      profileSyncRetryAt: null,
    });
    const run = participantRun(() => [participantRow("t1", "ACoAAAda0001")]);

    await poll(makePoller(sink, run));

    expect(sink.participantWrites).toEqual(["t1"]);
    expect(sink.profileWrites).toEqual([]);
  });

  it("refreshes an expired message sender profile without re-reading recent membership", async () => {
    const sink = new ParticipantSink();
    sink.cursors.set("t1", {
      threadId: "t1",
      lastMessageAt: new Date("2026-08-19T19:00:00.000Z"),
      lastMessagePreview: "old",
      lastSyncedAt: new Date("2026-08-19T19:01:00.000Z"),
      participantsLastReadAt: new Date(),
    });
    sink.profileStates.set("ACoAAAda0001", {
      participantId: "ACoAAAda0001",
      lastSuccessfulSyncAt: new Date(0),
      profileSyncFailureCount: 0,
      profileSyncRetryAt: null,
    });
    const run = rs.fn(async (args: string[]) => {
      if (args[1] === "inbox") return ok([inboxRow("t1", "2026-08-19T20:00:00.000Z")]);
      return ok([
        {
          ...snapshotRow("t1", "m1"),
          sender_participant_id: "ACoAAAda0001",
          sender_profile_url: "https://www.linkedin.com/in/ACoAAAda0001/",
          sender_headline: "Engineer",
          sender_type: "member",
        },
      ]);
    });

    await poll(makePoller(sink, run));

    expect(run.mock.calls.map((call) => call[0][1])).toEqual(["inbox", "thread-snapshot"]);
    expect(sink.participantWrites).toEqual([]);
    expect(sink.profileWrites.map((profile) => profile.participantId)).toEqual(["ACoAAAda0001"]);
  });

  it("keeps message and group-state sync when a profile update fails", async () => {
    const sink = new ParticipantSink();
    sink.profileFailures.set("ACoAAAda0001", new Error("profile write failed"));
    const run = rs.fn(async (args: string[]) => {
      if (args[1] === "inbox") return ok([inboxRow("t1", "2026-08-19T20:00:00.000Z")]);
      if (args[1] === "thread-participants") return ok([participantRow("t1", "ACoAAAda0001")]);
      return ok([
        {
          ...snapshotRow("t1", "m1"),
          conversation_is_group: true,
          sender_participant_id: "ACoAAAda0001",
          sender_profile_url: "https://www.linkedin.com/in/ACoAAAda0001/",
          sender_type: "member",
        },
      ]);
    });

    await expect(poll(makePoller(sink, run))).resolves.toBeUndefined();

    expect(sink.messages.map((message) => message.messageId)).toEqual(["m1"]);
    expect(sink.syncedMeta.get("t1")?.isGroup).toBe(true);
    expect(sink.participantWrites).toEqual(["t1"]);
    expect(sink.profileStates.get("ACoAAAda0001")).toMatchObject({
      lastSuccessfulSyncAt: null,
      profileSyncFailureCount: 1,
      profileSyncRetryAt: expect.any(Date),
    });
  });

  it("does not crawl participants a sink cannot store", async () => {
    const sink = new FakeSink();
    const run = participantRun(() => [participantRow("t1", "ACoAAAda0001")]);

    await poll(makePoller(sink, run));

    expect(run.mock.calls.map((c) => c[0][1])).toEqual(["inbox", "thread-snapshot"]);
  });

  it("a failed participant read leaves the message snapshot standing", async () => {
    const sink = new ParticipantSink();
    const run = rs.fn(async (args: string[]): Promise<OpencliResult> => {
      if (args[1] === "inbox") return ok([inboxRow("t1", "2026-08-19T20:00:00.000Z")]);
      if (args[1] === "thread-participants") {
        return { code: 1, stdout: "", stderr: "LinkedIn returned no participant data" };
      }
      return ok([snapshotRow("t1", "m1")]);
    });

    // Membership is a cache: a read that failed simply is not recorded, and it
    // must not cost the tick the messages it already mirrored.
    await expect(poll(makePoller(sink, run))).resolves.toBeUndefined();

    expect(sink.messages.map((m) => m.messageId)).toEqual(["m1"]);
    expect(sink.synced).toEqual(["t1"]);
    expect(sink.participantWrites).toEqual([]);
  });

  it("an auth wall during the participant read still fails the tick", async () => {
    const sink = new ParticipantSink();
    const run = rs.fn(async (args: string[]): Promise<OpencliResult> => {
      if (args[1] === "inbox") return ok([inboxRow("t1", "2026-08-19T20:00:00.000Z")]);
      if (args[1] === "thread-participants") {
        return { code: 69, stdout: "ok: false\nerror:\n  code: AUTH_REQUIRED", stderr: "" };
      }
      return ok([snapshotRow("t1", "m1")]);
    });

    // A signed-out session is not a per-thread hiccup — the grant owner has to
    // hear about it.
    await expect(poll(makePoller(sink, run))).rejects.toBeInstanceOf(OpencliAuthError);
  });

  it("seeds participants from stored messages once, without calling opencli", async () => {
    const sink = new ParticipantSink();
    const run = participantRun(() => [participantRow("t1", "ACoAAAda0001")]);

    await whilePolling(makePoller(sink, run), () =>
      Effect.gen(function* () {
        yield* advance(MAX_INTERVAL_MS);
        expect(run.mock.calls.filter(([args]) => args[1] === "inbox").length).toBeGreaterThan(1);
      }),
    );

    expect(sink.backfills).toBe(1);
    // The seed reads rows already on disk; every opencli call belongs to the
    // normal poll path.
    expect(new Set(run.mock.calls.map((c) => c[0][1]))).toEqual(
      new Set(["inbox", "thread-snapshot", "thread-participants"]),
    );
  });
});

describe("LinkedInInboxPoller.run", () => {
  const down: OpencliResult = { code: 1, stdout: "", stderr: "cdp unreachable" };
  const authWall: OpencliResult = {
    code: 69,
    stdout: "ok: false\nerror:\n  code: AUTH_REQUIRED",
    stderr: "",
  };

  it("polls at once, then again after a wait inside the interval", async () => {
    const run = rs.fn(async (_args: string[]) => ok([]));
    await whilePolling(makePoller(new FakeSink(), run), () =>
      Effect.gen(function* () {
        expect(run).toHaveBeenCalledTimes(1);
        yield* advance(MIN_INTERVAL_MS - 1);
        expect(run).toHaveBeenCalledTimes(1);
        yield* advance(MAX_INTERVAL_MS - MIN_INTERVAL_MS + 1);
        expect(run).toHaveBeenCalledTimes(2);
      }),
    );
  });

  it("retries soon, without degrading, when the browser is not up yet after start", async () => {
    let browserUp = false;
    const run = rs.fn(async (_args: string[]) => (browserUp ? ok([]) : down));
    const poller = makePoller(new FakeSink(), run);

    await whilePolling(poller, (onSignedOut) =>
      Effect.gen(function* () {
        browserUp = true;
        yield* advance(STARTUP_RETRY_MS);
        expect(run).toHaveBeenCalledTimes(2);
        expect(poller.getRuntimeDegradation()).toBeNull();
        expect(onSignedOut).not.toHaveBeenCalled();
      }),
    );
  });

  it("reports each poll that finds the session signed out, and polls on", async () => {
    const run = rs.fn(async (_args: string[]) => authWall);
    const poller = makePoller(new FakeSink(), run);

    await whilePolling(poller, (onSignedOut) =>
      Effect.gen(function* () {
        expect(onSignedOut).toHaveBeenCalledTimes(1);
        expect(onSignedOut).toHaveBeenCalledWith(expect.any(OpencliAuthError));
        // A renewal that gets no answer leaves the Talker running.
        yield* advance(MAX_INTERVAL_MS);
        expect(onSignedOut.mock.calls.length).toBeGreaterThan(1);
        expect(poller.getRuntimeDegradation()).toBeNull();
      }),
    );
  });

  it("retries an auth wall whoami does not confirm, rather than rejecting the session", async () => {
    const run = rs.fn(async (args: string[]) =>
      args[1] === "whoami" ? ok({ logged_in: true, name: "Me" }) : authWall,
    );

    await whilePolling(makePoller(new FakeSink(), run), (onSignedOut) =>
      Effect.gen(function* () {
        yield* advance(STARTUP_RETRY_MS);
        expect(run.mock.calls.map(([args]) => args[1])).toEqual([
          "inbox",
          "whoami",
          "inbox",
          "whoami",
        ]);
        expect(onSignedOut).not.toHaveBeenCalled();
      }),
    );
  });

  it("reports a runtime degradation after two consecutive transient failures, and clears it on success", async () => {
    let failing = true;
    const poller = makePoller(new FakeSink(), async () => (failing ? down : ok([])), {
      minIntervalMs: MIN_INTERVAL_MS,
      maxIntervalMs: MIN_INTERVAL_MS,
    });

    await whilePolling(poller, (onSignedOut) =>
      Effect.gen(function* () {
        // The startup retries are not counted.
        for (let i = 0; i < 6; i++) yield* advance(STARTUP_RETRY_MS);
        expect(poller.getRuntimeDegradation()).toBeNull();
        yield* advance(MIN_INTERVAL_MS);
        expect(poller.getRuntimeDegradation()).toEqual({
          reason: expect.stringContaining("failed 2 times in a row (opencli linkedin inbox failed"),
          retryAt: new Date(6 * STARTUP_RETRY_MS + 2 * MIN_INTERVAL_MS).toISOString(),
        });
        expect(onSignedOut).not.toHaveBeenCalled();

        failing = false;
        yield* advance(MIN_INTERVAL_MS);
        expect(poller.getRuntimeDegradation()).toBeNull();
      }),
    );
  });

  it("polls on after a listing it cannot process", async () => {
    const sink = new FakeSink();
    let broken = true;
    sink.getThreadCursors = async () => (broken ? (undefined as never) : new Map());
    const run = rs.fn(async (args: string[]) =>
      args[1] === "inbox"
        ? ok([inboxRow("t1", "2026-08-19T20:00:00.000Z")])
        : ok([snapshotRow("t1", "m1")]),
    );

    await whilePolling(makePoller(sink, run), () =>
      Effect.gen(function* () {
        expect(sink.synced).toEqual([]);
        broken = false;
        yield* advance(STARTUP_RETRY_MS);
        expect(sink.synced).toEqual(["t1"]);
      }),
    );
  });
});

/**
 * Promotion is a guardian action, never a consequence of syncing. A LinkedIn
 * inbox holds many accounts — recruiters, newsletters, strangers — that must
 * not walk into the curated person graph on their own.
 *
 * The sink contract is the guarantee: it exposes no way to write `persons`. This
 * runs the poller against the real store to show that holds end to end, not just
 * against a fake that could not have promoted anyone anyway.
 */
describe("LinkedInInboxPoller and the person graph", () => {
  it("mirrors a thread's participants without promoting any of them", async () => {
    const testDb = createTestDb();
    try {
      const store = new LinkedInStoreRepository(testDb.db);
      const run = rs.fn(async (args: string[]) => {
        if (args[1] === "inbox") return ok([inboxRow("t1", "2026-08-19T20:00:00.000Z")]);
        if (args[1] === "thread-participants") return ok([participantRow("t1", "ACoAAAda0001")]);
        return ok([snapshotRow("t1", "m1")]);
      });

      await poll(makePoller(store.mirrorOf("me"), run));

      // The mirror did its job...
      expect(
        (await store.mirrorOf("me").getThreadParticipants("t1")).map((p) => p.participantId),
      ).toEqual(["ACoAAAda0001"]);
      // ...and left the person graph alone.
      expect(await store.listParticipants()).toEqual([
        expect.objectContaining({ participantId: "ACoAAAda0001" }),
      ]);
      expect(testDb.db.all(sql`SELECT id FROM persons`)).toEqual([]);
      expect(testDb.db.all(sql`SELECT person_id FROM links`)).toEqual([]);
    } finally {
      testDb.close();
    }
  });
});
