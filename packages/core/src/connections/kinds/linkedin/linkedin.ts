// LinkedIn inbox poller. Channel contract: docs/architecture/channels.md.
//
// LinkedIn has no push surface Rome can subscribe to: the session lives in the
// server-side Chrome profile and opencli reads the messaging UI through it. So
// ingestion is a poll — each tick lists the inbox, diffs the listing against
// the mirror's per-thread watermarks, and snapshots only the threads whose
// latest message moved. The cadence is deliberately jittered (a fresh uniform
// delay in [min, max] every tick, not a fixed interval) so the traffic pattern
// does not look like a metronome to LinkedIn.
//
// Fault taxonomy (mirrors the whatsapp/telegram-user split):
//   - an auth wall / signed-out session → `onSignedOut` (the Talker maps it
//     to CredentialRejected{ grant: "session" } → renew-probe → degrade);
//   - anything else (CDP down, timeout, shape drift) is transient: it never
//     touches grant state. After two consecutive failed ticks the poller
//     reports a runtime degradation so the dashboard shows amber "Degraded"
//     with the reason, and the next successful tick clears it.

import { Cause, Clock, Effect, Random } from "effect";
import { createLogger } from "../../../logger.js";
import type { CapabilityDegradation } from "../../types.js";
import {
  askOpencli,
  describeCause,
  OpencliAuthError,
  type OpencliError,
  type OpencliResult,
  parseInbox,
  parseThreadParticipants,
  parseThreadSnapshot,
  type LinkedInInboxRow,
  type RunOpencli,
  type RunOpencliOptions,
  whoami,
} from "./linkedin-cli.js";
import {
  LinkedInParticipantProfileSynchronizer,
  type LinkedInParticipantProfileSynchronizerOptions,
} from "./linkedin-profile-sync.js";
import {
  linkedInMemberIdFromProfileUrl,
  type LinkedInMirrorFailed,
  type LinkedInParticipantInput,
  type LinkedInSyncSink,
  type LinkedInThreadCursor,
  mirror,
} from "./linkedin-sync.js";

const log = createLogger("linkedin");

const DEFAULT_INBOX_LIMIT = 40;
const DEFAULT_THREAD_FETCH_LIMIT = 25;
const DEFAULT_MAX_SNAPSHOTS_PER_TICK = 6;
const DEFAULT_MEMBERSHIP_REFRESH_INTERVAL_MS = 60 * 60_000;
const SNAPSHOT_TIMEOUT_MS = 240_000;
/** One failed tick is routine (a Chrome restart, a slow page); the guardian is
 *  warned once failures look persistent. */
const DEGRADE_AFTER_CONSECUTIVE_FAILURES = 2;
/** The container starts Chrome only after Rome is healthy, so polls right after
 *  starting can find no browser yet. Those retry soon, uncounted, for about three
 *  minutes, which outlasts the container's wait for Rome. */
const STARTUP_RETRY_DELAY_MS = 30_000;
const STARTUP_RETRIES = 6;

export interface LinkedInPollerOptions {
  sink: LinkedInSyncSink;
  run: RunOpencli;
  /** Every wait draws a fresh uniform delay in [min, max]. */
  minIntervalMs: number;
  maxIntervalMs: number;
  inboxLimit?: number;
  threadFetchLimit?: number;
  maxSnapshotsPerTick?: number;
  /** Minimum age of an authoritative membership read before refreshing it. */
  membershipRefreshIntervalMs?: number;
  /** Account-scoped profile freshness and retry policy. */
  profileSync?: LinkedInParticipantProfileSynchronizerOptions;
}

/**
 * Whether a thread's inbox listing has moved past the mirror's watermark. A
 * never-snapshotted thread is always stale (first connect backfills the
 * inbox a capped batch per tick). Listing rows that carry no timestamp fall
 * back to the preview text.
 */
export function threadNeedsSnapshot(
  row: LinkedInInboxRow,
  cursor: LinkedInThreadCursor | undefined,
): boolean {
  if (!cursor || cursor.lastSyncedAt === null) return true;
  if (row.lastMessageAt) {
    if (!cursor.lastMessageAt) return true;
    return row.lastMessageAt.getTime() !== cursor.lastMessageAt.getTime();
  }
  return (row.lastMessagePreview ?? "") !== (cursor.lastMessagePreview ?? "");
}

export class LinkedInInboxPoller {
  private readonly sink: LinkedInSyncSink;
  private readonly opencli: RunOpencli;
  private readonly minIntervalMs: number;
  private readonly maxIntervalMs: number;
  private readonly inboxLimit: number;
  private readonly threadFetchLimit: number;
  private readonly maxSnapshotsPerTick: number;
  private readonly membershipRefreshIntervalMs: number;
  private readonly profileSynchronizer: LinkedInParticipantProfileSynchronizer | null;

  /** Only {@link run} writes it. */
  #degradation: CapabilityDegradation | null = null;

  constructor(opts: LinkedInPollerOptions) {
    this.sink = opts.sink;
    this.opencli = opts.run;
    this.minIntervalMs = opts.minIntervalMs;
    this.maxIntervalMs = opts.maxIntervalMs;
    this.inboxLimit = opts.inboxLimit ?? DEFAULT_INBOX_LIMIT;
    this.threadFetchLimit = opts.threadFetchLimit ?? DEFAULT_THREAD_FETCH_LIMIT;
    this.maxSnapshotsPerTick = opts.maxSnapshotsPerTick ?? DEFAULT_MAX_SNAPSHOTS_PER_TICK;
    this.membershipRefreshIntervalMs =
      opts.membershipRefreshIntervalMs ?? DEFAULT_MEMBERSHIP_REFRESH_INTERVAL_MS;
    const getStates = opts.sink.getParticipantProfileSyncStates?.bind(opts.sink);
    const upsertProfile = opts.sink.upsertParticipantProfile?.bind(opts.sink);
    const recordFailure = opts.sink.recordParticipantProfileSyncFailure?.bind(opts.sink);
    this.profileSynchronizer =
      getStates && upsertProfile && recordFailure
        ? new LinkedInParticipantProfileSynchronizer(
            {
              getParticipantProfileSyncStates: getStates,
              upsertParticipantProfile: upsertProfile,
              recordParticipantProfileSyncFailure: recordFailure,
            },
            opts.profileSync,
          )
        : null;
  }

  /**
   * Polls at once, since a fresh connect should mirror right away, then again
   * after each wait, until interrupted. `onSignedOut` hears each poll that found
   * the session behind the browser signed out. Polling goes on after it: the
   * registry stops the Talker only once it has decided the grant is broken.
   */
  run(onSignedOut: (cause: OpencliAuthError) => void): Effect.Effect<never> {
    return Effect.gen({ self: this }, function* () {
      let startupRetriesLeft = STARTUP_RETRIES;
      let failures = 0;
      let failureMessage = "";
      yield* this.#seedParticipants;
      while (true) {
        let delay = Math.round(
          yield* Random.nextBetween(
            this.minIntervalMs,
            Math.max(this.minIntervalMs, this.maxIntervalMs),
          ),
        );
        const failure = yield* this.#pollFailure;
        if (failure === null) {
          failures = 0;
          startupRetriesLeft = 0;
        } else if (failure instanceof OpencliAuthError && (yield* this.#signedOut)) {
          // Grant state owns the user-facing warning from here.
          onSignedOut(failure);
        } else if (startupRetriesLeft > 0) {
          startupRetriesLeft--;
          delay = STARTUP_RETRY_DELAY_MS;
          log.info("linkedin poll failed while the browser may still be starting; retrying soon", {
            error: describeCause(failure),
          });
        } else {
          failures++;
          failureMessage = describeCause(failure);
          log.warn("linkedin poll failed", {
            consecutiveFailures: failures,
            error: failureMessage,
          });
        }
        const nextRunAt = new Date((yield* Clock.currentTimeMillis) + delay);
        this.#degradation =
          failures < DEGRADE_AFTER_CONSECUTIVE_FAILURES
            ? null
            : {
                reason:
                  `LinkedIn sync has failed ${failures} times in a row (${failureMessage}). ` +
                  "Rome keeps retrying automatically.",
                retryAt: nextRunAt.toISOString(),
              };
        yield* Effect.sleep(delay);
      }
    });
  }

  /** One poll, answering what it failed with, or null. A bug in reading a row
   *  is a failed poll too, so it never ends the polling. */
  get #pollFailure(): Effect.Effect<unknown> {
    return this.pollOnce.pipe(
      Effect.as(null),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(Cause.squash(cause)),
      ),
    );
  }

  /** Whether `whoami` also finds the session signed out. A checkpoint
   *  interstitial looks like an auth wall, but renewing cannot change it. A
   *  probe that fails for any other reason says nothing about the session. */
  get #signedOut(): Effect.Effect<boolean> {
    return whoami(this.opencli).pipe(
      Effect.as(false),
      Effect.catch((error) => Effect.succeed(error instanceof OpencliAuthError)),
    );
  }

  /** Runtime health beside the unlocked capability: non-null while polls are
   *  persistently failing without the session being signed out. */
  getRuntimeDegradation(): CapabilityDegradation | null {
    return this.#degradation;
  }

  /** One poll: list the inbox, upsert the listing, snapshot stale threads.
   *  Public as the unit-test entry point; {@link run} makes the production ones.
   *
   *  Interrupting it ends the opencli command in flight, or the next one, and
   *  never comes between store writes: a listing or membership read that is
   *  only half stored looks fresh, and would not be read again. */
  readonly pollOnce = Effect.gen({ self: this }, function* () {
    const rows = yield* this.#ask(
      ["linkedin", "inbox", "--limit", String(this.inboxLimit)],
      parseInbox,
    );

    // Read the watermarks BEFORE upserting the listing — the upsert advances
    // `lastMessageAt`, which is exactly the field the diff compares.
    const cursors = yield* mirror(() => this.sink.getThreadCursors(rows.map((r) => r.threadId)));
    const stale = rows
      .filter((row) => threadNeedsSnapshot(row, cursors.get(row.threadId)))
      .sort((a, b) => a.rank - b.rank);

    yield* mirror(() =>
      this.sink.upsertThreads(
        rows.map((row) => ({
          threadId: row.threadId,
          threadUrl: row.threadUrl,
          personName: row.personName,
          lastMessagePreview: row.lastMessagePreview,
          lastMessageAt: row.lastMessageAt,
          unread: row.unread,
          counterpartyType: row.counterpartyType,
          category: row.category,
        })),
      ),
    );

    const batch = stale.slice(0, this.maxSnapshotsPerTick);
    if (stale.length > batch.length) {
      log.info("linkedin snapshot backlog capped for this tick", {
        stale: stale.length,
        synced: batch.length,
      });
    }

    for (const row of batch) {
      yield* this.#snapshotThread(row, cursors.get(row.threadId));
    }
    if (batch.length > 0) {
      log.info("linkedin threads synced", { threads: batch.length });
    }
  }).pipe(Effect.uninterruptible);

  /** The part of a poll that an interrupt ends. */
  #ask<A>(
    args: string[],
    parse: (result: OpencliResult) => A,
    opts?: RunOpencliOptions,
  ): Effect.Effect<A, OpencliError> {
    return Effect.interruptible(askOpencli(this.opencli, args, parse, opts));
  }

  readonly #snapshotThread = Effect.fnUntraced(function* (
    this: LinkedInInboxPoller,
    row: LinkedInInboxRow,
    cursor: LinkedInThreadCursor | undefined,
  ): Effect.fn.Return<void, OpencliError | LinkedInMirrorFailed> {
    const messages = yield* this.#ask(
      [
        "linkedin",
        "thread-snapshot",
        "--thread-url",
        row.threadUrl,
        "--limit",
        String(this.threadFetchLimit),
      ],
      parseThreadSnapshot,
      { timeoutMs: SNAPSHOT_TIMEOUT_MS },
    );
    yield* mirror(() =>
      this.sink.upsertMessages(
        messages.map((m) => ({
          messageId: m.messageId,
          threadId: m.threadId,
          sentAt: m.sentAt,
          senderName: m.senderName,
          senderProfileUrl: m.senderProfileUrl,
          senderHeadline: m.senderHeadline,
          senderType: m.senderType,
          senderIsSelf: m.senderIsSelf,
          text: m.text,
          subject: m.subject,
          reactionCount: m.reactionCount,
        })),
      ),
    );
    // The snapshot's own participant count is not persisted: the thread's
    // membership read below is what the count is derived from, so storing the
    // snapshot's number too would just be a second answer to the same question.
    yield* mirror(() =>
      this.sink.markThreadSynced(row.threadId, {
        conversationTitle: messages.find((m) => m.conversationTitle)?.conversationTitle ?? null,
        isGroup: messages.find((m) => m.conversationIsGroup != null)?.conversationIsGroup ?? null,
      }),
    );
    yield* this.#syncMessageProfiles(messages);
    yield* this.#syncThreadParticipants(row, cursor);
  });

  readonly #syncMessageProfiles = Effect.fnUntraced(function* (
    this: LinkedInInboxPoller,
    messages: ReturnType<typeof parseThreadSnapshot>,
  ) {
    if (!this.profileSynchronizer) return;
    const profiles: LinkedInParticipantInput[] = [];
    for (const message of messages) {
      const participantId =
        message.senderParticipantId ?? linkedInMemberIdFromProfileUrl(message.senderProfileUrl);
      if (!participantId) continue;
      profiles.push({
        participantId,
        name: message.senderName,
        headline: message.senderHeadline,
        profileUrl: message.senderProfileUrl,
        type: message.senderType,
        isSelf: message.senderIsSelf,
      });
    }
    yield* this.profileSynchronizer.sync(profiles);
  });

  /**
   * Read the thread's membership and replace the stored set with it. Runs
   * after the snapshot rather than inside it: the snapshot's per-message rows
   * only prove senders, while this command reads the conversation's own
   * participant list and so also names members who have never posted.
   *
   * A failed read is not fatal. Membership is a cache of a pull-only mirror,
   * so the honest response to a failure is to record nothing — the thread's
   * `participants_last_read_at` simply does not advance and the previous set
   * stays visibly stale — rather than to throw away the messages this tick
   * already mirrored. A signed-out session is the exception: that is not a
   * per-thread hiccup, and the grant owner has to hear about it.
   */
  readonly #syncThreadParticipants = Effect.fnUntraced(function* (
    this: LinkedInInboxPoller,
    row: LinkedInInboxRow,
    cursor: LinkedInThreadCursor | undefined,
  ): Effect.fn.Return<void, OpencliAuthError | LinkedInMirrorFailed> {
    const replaceMembership = this.sink.replaceThreadParticipantMembership?.bind(this.sink);
    // No point paying for a crawl whose result nothing can store.
    if (!replaceMembership) return;
    // A snapshot refreshes the send-safety group verdict independently.
    // Authoritative membership has its own thread-scoped clock, so one active
    // conversation does not need a second page load for every message.
    if (
      cursor?.participantsLastReadAt &&
      (yield* Clock.currentTimeMillis) - cursor.participantsLastReadAt.getTime() <
        this.membershipRefreshIntervalMs
    ) {
      return;
    }

    const participants = yield* this.#ask(
      ["linkedin", "thread-participants", "--thread-url", row.threadUrl],
      parseThreadParticipants,
      { timeoutMs: SNAPSHOT_TIMEOUT_MS },
    ).pipe(
      Effect.catchTag("OpencliCommandError", (error) => {
        log.warn("linkedin participant read failed; membership left as-is", {
          threadId: row.threadId,
          error: error.message,
        });
        return Effect.succeed(null);
      }),
    );
    if (!participants) return;

    yield* mirror(() =>
      replaceMembership(
        row.threadId,
        participants.map((p) => ({
          participantId: p.participantId,
          isSelf: p.isSelf,
        })),
      ),
    );
    if (!this.profileSynchronizer) return;
    yield* this.profileSynchronizer.sync(
      participants.map((participant) => ({
        participantId: participant.participantId,
        name: participant.name,
        headline: participant.headline,
        profileUrl: participant.profileUrl,
        type: participant.type,
        isSelf: participant.isSelf,
      })),
    );
  });

  /**
   * Seed the participant tables from messages the mirror already holds, once
   * per run. Every sender already recorded carries their member id, so an
   * inbox polled before participants existed knows most of its membership
   * without a single new page load. Best-effort: a failed seed must not cost
   * the poll that follows it.
   */
  readonly #seedParticipants = Effect.suspend(() => {
    const backfill = this.sink.backfillParticipantsFromMessages?.bind(this.sink);
    if (!backfill) return Effect.void;
    return mirror(backfill).pipe(
      Effect.asVoid,
      Effect.catch((error) =>
        Effect.sync(() =>
          log.warn("linkedin participant backfill failed", { error: error.message }),
        ),
      ),
    );
  });
}
