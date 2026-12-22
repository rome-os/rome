import { Clock, Effect } from "effect";
import { createLogger } from "../../../logger.js";
import {
  type LinkedInMirrorFailed,
  type LinkedInParticipantInput,
  type LinkedInParticipantProfileSyncState,
  type LinkedInThreadParticipantInput,
  mirror,
} from "./linkedin-sync.js";

const log = createLogger("linkedin-profile-sync");

export const DEFAULT_LINKEDIN_PROFILE_REFRESH_INTERVAL_MS = 24 * 60 * 60_000;
export const DEFAULT_LINKEDIN_PROFILE_RETRY_BASE_MS = 5 * 60_000;
export const DEFAULT_LINKEDIN_PROFILE_RETRY_MAX_MS = 6 * 60 * 60_000;

export interface LinkedInParticipantProfileStore {
  getParticipantProfileSyncStates(
    participantIds: string[],
  ): Promise<Map<string, LinkedInParticipantProfileSyncState>>;
  upsertParticipantProfile(participant: LinkedInParticipantInput): Promise<void>;
  recordParticipantProfileSyncFailure(
    participant: LinkedInThreadParticipantInput,
    failureCount: number,
    retryAt: Date,
  ): Promise<void>;
}

export interface LinkedInParticipantProfileSynchronizerOptions {
  refreshIntervalMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export type LinkedInParticipantProfileSyncResult = "synced" | "fresh" | "backoff" | "failed";

/**
 * Account-scoped profile cache shared by every LinkedIn thread, whose freshness
 * the durable store keeps across restarts. This consumes basic metadata already
 * attached to messaging responses; it never calls LinkedIn's separate
 * `contact-info` profile endpoint.
 */
export class LinkedInParticipantProfileSynchronizer {
  private readonly refreshIntervalMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;

  constructor(
    private readonly store: LinkedInParticipantProfileStore,
    opts: LinkedInParticipantProfileSynchronizerOptions = {},
  ) {
    this.refreshIntervalMs = opts.refreshIntervalMs ?? DEFAULT_LINKEDIN_PROFILE_REFRESH_INTERVAL_MS;
    this.retryBaseMs = opts.retryBaseMs ?? DEFAULT_LINKEDIN_PROFILE_RETRY_BASE_MS;
    this.retryMaxMs = opts.retryMaxMs ?? DEFAULT_LINKEDIN_PROFILE_RETRY_MAX_MS;
  }

  /** Syncs each account once, all at the same time. */
  sync(
    participants: LinkedInParticipantInput[],
  ): Effect.Effect<Map<string, LinkedInParticipantProfileSyncResult>> {
    const unique = new Map(
      participants.map((participant) => [participant.participantId, participant]),
    );
    return Effect.forEach(
      unique.values(),
      (participant) =>
        Effect.map(
          this.#syncOne(participant),
          (result) => [participant.participantId, result] as const,
        ),
      { concurrency: "unbounded" },
    ).pipe(Effect.map((entries) => new Map(entries)));
  }

  readonly #syncOne = Effect.fnUntraced(function* (
    this: LinkedInParticipantProfileSynchronizer,
    participant: LinkedInParticipantInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    let state: LinkedInParticipantProfileSyncState | undefined;
    return yield* Effect.gen({ self: this }, function* () {
      const states = yield* mirror(() =>
        this.store.getParticipantProfileSyncStates([participant.participantId]),
      );
      state = states.get(participant.participantId);
      if (state?.profileSyncRetryAt && state.profileSyncRetryAt.getTime() > now) return "backoff";
      if (
        state?.lastSuccessfulSyncAt &&
        now - state.lastSuccessfulSyncAt.getTime() < this.refreshIntervalMs
      ) {
        return "fresh";
      }
      yield* mirror(() => this.store.upsertParticipantProfile(participant));
      return "synced";
    }).pipe(Effect.catch((error) => this.#recordFailure(participant, state, now, error)));
  });

  readonly #recordFailure = Effect.fnUntraced(function* (
    this: LinkedInParticipantProfileSynchronizer,
    participant: LinkedInParticipantInput,
    state: LinkedInParticipantProfileSyncState | undefined,
    now: number,
    error: LinkedInMirrorFailed,
  ) {
    const failureCount = (state?.profileSyncFailureCount ?? 0) + 1;
    const retryAt = new Date(now + this.retryDelayMs(failureCount));
    yield* mirror(() =>
      this.store.recordParticipantProfileSyncFailure(
        { participantId: participant.participantId, isSelf: participant.isSelf },
        failureCount,
        retryAt,
      ),
    ).pipe(
      Effect.catch((recordError) =>
        Effect.sync(() =>
          log.warn("linkedin profile sync failure state could not be recorded", {
            participantId: participant.participantId,
            error: recordError.message,
          }),
        ),
      ),
    );
    log.warn("linkedin participant profile sync failed", {
      participantId: participant.participantId,
      failureCount,
      retryAt: retryAt.toISOString(),
      error: error.message,
    });
    return "failed" as const;
  });

  private retryDelayMs(failureCount: number): number {
    const exponent = Math.min(Math.max(0, failureCount - 1), 30);
    return Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** exponent);
  }
}
