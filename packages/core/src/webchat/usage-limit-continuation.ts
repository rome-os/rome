import type { SessionActor } from "../access/session-actor.js";
import {
  isAnthropicUsageLimitError,
  type ModelAccountReports,
  type ModelAccounts,
  type ProviderId,
} from "../agent/index.js";
import { failoverReason } from "../agent/index.js";
import { createLogger } from "../logger.js";
import type { ChatsWebChatRepository, ErroredTurn } from "./chats-webchat-repository.js";
import {
  type ContinuationRunner,
  isRecentActivity,
  MAX_RESTART_INACTIVITY_MS,
} from "./restart-continuation.js";

const log = createLogger("usage-limit-continuation");
const USAGE_LIMIT_MARKER = "<usage_limit_recovery>";
/** The longest excerpt `getRestartGuardianPrompt` returns. */
const EXCERPT_LIMIT = 1000;

/** `request` is empty when no excerpt is known. `refused` marks a request that never reached a model. */
export function usageLimitContinuationPrompt(request: string, refused: boolean): string {
  return (
    USAGE_LIMIT_MARKER +
    "The previous turn in this chat stopped because a model usage limit was reached, and the provider is available again. " +
    (refused
      ? "That request was refused before it reached a model, so none of it was done. Treat it as the request to act on. "
      : "") +
    "Read this chat's history to see what was running. " +
    "Check the actual state of the work and verify anything uncertain. Do only what remains. " +
    "If a side-effecting action cannot be confirmed, ask the guardian rather than redo it. " +
    (request.length >= EXCERPT_LIMIT
      ? `The request below is cut at ${EXCERPT_LIMIT} characters, so read the chat for its full text. `
      : "") +
    "</usage_limit_recovery>" +
    (request
      ? `\n\n${refused ? "Refused request" : "Stopped request (may already be partly complete)"}:\n${request}`
      : "")
  );
}

/**
 * The provider whose usage limit stopped this turn, or null when something else did.
 * A mid-run error block does not name its provider, so the chat's model pin does.
 * An error that names another provider than the pin is left stopped.
 * Spend limits, credit balances and sign-in problems are not usage limits.
 */
function usageLimitProviderOf(
  { failure, pinnedProvider }: ErroredTurn,
  reports: ModelAccountReports,
): ProviderId | null {
  // A resumed session runs on its pin, so a refusal on another provider would not be retried there.
  if (failure.provider && pinnedProvider && failure.provider !== pinnedProvider) return null;
  const provider = failure.provider ?? pinnedProvider;
  if (provider !== "openai" && provider !== "anthropic") return null;
  if (failoverReason({ ...failure, provider }, reports) !== "quota") return null;
  const stated =
    failure.code === "usage_limit" ||
    failure.reason === "quota_exhausted" ||
    isAnthropicUsageLimitError(failure.message);
  return stated ? provider : null;
}

type ContinuationRepo = Pick<
  ChatsWebChatRepository,
  "getLatestErroredTurns" | "canContinueAfterUsageLimit" | "getRestartLastActivityAt"
>;

/**
 * The provider whose return continues this stopped turn, when the sweep at
 * `at` (ms) would take it, else null. The sweep and a card's promise read
 * this one rule.
 */
function continuationProvider(
  repo: ContinuationRepo,
  stop: ErroredTurn,
  reports: ModelAccountReports,
  at: number,
): ProviderId | null {
  const { turn } = stop;
  // The marker lives in turn_start's prompt, so a recovery can never be recovered again.
  if (!turn.runtimeSessionId || turn.prompt.includes(USAGE_LIMIT_MARKER)) return null;
  const provider = usageLimitProviderOf(stop, reports);
  if (!provider || !repo.canContinueAfterUsageLimit(turn)) return null;
  return isRecentActivity(repo.getRestartLastActivityAt(turn), at) ? provider : null;
}

/**
 * Whether the continuation, sweeping once the limit ends at `until`, would run
 * the chat's stopped turn again: what a quota card may promise.
 */
export function usageLimitContinuationTakes(
  repo: ContinuationRepo,
  chatId: string,
  until: number,
  reports: ModelAccountReports,
): boolean {
  const stop = repo
    .getLatestErroredTurns(until - MAX_RESTART_INACTIVITY_MS)
    .find((candidate) => candidate.turn.sessionId === chatId);
  return stop !== undefined && continuationProvider(repo, stop, reports, until) !== null;
}

export interface UsageLimitContinuationOptions {
  accounts: Pick<ModelAccounts, "read" | "refresh" | "onChanged">;
  repo: Pick<
    ChatsWebChatRepository,
    | "getLatestErroredTurns"
    | "canContinueAfterUsageLimit"
    | "getRestartGuardianPrompt"
    | "getRestartLastActivityAt"
  >;
  runner: ContinuationRunner;
  /** Who a continuation acts for: the person whose turn it continues. Absent, no one. */
  actorOf?: (turn: ErroredTurn["turn"]) => Promise<SessionActor | undefined>;
  /** Whether the turn held several people's input. Absent, it did not. */
  severalPeopleOf?: (turn: ErroredTurn["turn"]) => boolean;
  /**
   * A stopped turn is about to run again, as its continuation. What its end
   * settled as failed works again, until the continuation ends.
   */
  onContinue?: (turn: ErroredTurn["turn"]) => Promise<unknown> | void;
}

/**
 * Continues turns a usage limit stopped, once the limit has cleared: the
 * guardian's own, and a task chat's, which runs unattended. Call once after
 * startup. Each settled read of an account that shows its provider available
 * sweeps that provider's stopped turns, one chat at a time. A turn with
 * activity in the last day, in a top-level dashboard chat nobody has written
 * in since, gets one continuation.
 * Returns what stops it.
 */
export function startUsageLimitContinuation(options: UsageLimitContinuationOptions): () => void {
  const { accounts, repo, runner } = options;
  // Stopped turns already handed over, so repeated reads never continue one twice.
  const attempted = new Set<string>();
  const pending = new Set<ProviderId>();
  let sweeping = false;
  let stopped = false;

  const available = (provider: ProviderId) => accounts.read()[provider]?.state === "available";

  const sweep = async (provider: ProviderId): Promise<void> => {
    if (!available(provider)) return;
    for (const stop of repo.getLatestErroredTurns(Date.now() - MAX_RESTART_INACTIVITY_MS)) {
      if (stopped) return;
      const { turn } = stop;
      if (attempted.has(turn.messageId)) continue;
      try {
        if (continuationProvider(repo, stop, accounts.read(), Date.now()) !== provider) continue;
        const runtimeSessionId = turn.runtimeSessionId;
        if (!runtimeSessionId) continue;
        // A continuation against a provider that is limited again would fail at once.
        if (!available(provider)) return;
        attempted.add(turn.messageId);
        const actor = await options.actorOf?.(turn);
        const severalPeople = options.severalPeopleOf?.(turn) === true;
        let dropped = false;
        const outcome = await runner.runAndReport(
          {
            agentName: turn.agentName,
            sessionId: runtimeSessionId,
            channel: "webchat",
            threadId: turn.sessionId,
            prompt: usageLimitContinuationPrompt(
              repo.getRestartGuardianPrompt(turn),
              stop.failure.code === "model_provider_unavailable" ||
                stop.failure.code === "no_model_provider_available",
            ),
          },
          {
            inputLabel: "Usage limit recovery",
            recoveringInput: true,
            // It carries on the chat's own work: a message meanwhile joins it.
            continues: true,
            // At the tier of the turn it carries on (docs/design/access.md).
            tierSource: { continues: turn.turnId },
            ...(actor ? { actor } : {}),
            ...(severalPeople ? { severalPeople: true as const } : {}),
            shouldRun: () => {
              const run = !stopped && available(provider) && repo.canContinueAfterUsageLimit(turn);
              if (!run) dropped = true;
              return run;
            },
            onStart: () => {
              void Promise.resolve(options.onContinue?.(turn)).catch(() => undefined);
            },
          },
        );
        // A turn that never ran is still stopped, and the next reset may continue it.
        if (dropped) {
          attempted.delete(turn.messageId);
        } else if (outcome === "failed") {
          // A turn that fails on the limit again marks the account, but the read that
          // shows it is still in flight, so wait for it before the next chat. A failed
          // read keeps the old answer, so the next chat waits for a read that works, and
          // a sweep that a read queued during this turn must not start it sooner.
          if (!(await accounts.refresh(provider))) {
            pending.delete(provider);
            return;
          }
        }
      } catch (error) {
        log.warn("could not continue usage-limit turn", {
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          error: String(error),
        });
      }
    }
  };

  // One sweep at a time. A request that arrives during one runs after it.
  const drain = async (): Promise<void> => {
    if (sweeping) return;
    sweeping = true;
    try {
      for (const provider of pending) {
        pending.delete(provider);
        if (stopped) break;
        await sweep(provider).catch((error) =>
          log.warn("usage-limit sweep failed", { provider, error: String(error) }),
        );
      }
    } finally {
      sweeping = false;
    }
  };

  // A read that failed shows nothing new, so it starts no sweep. The next one that works does.
  // The pass over state remembered before this started has no read to report, and counts as one that worked.
  const onRead = (
    provider: ProviderId,
    change: "authorization" | "refreshed",
    succeeded?: boolean,
  ): void => {
    if (!stopped && change === "refreshed" && succeeded !== false && available(provider)) {
      pending.add(provider);
      void drain();
    }
  };

  // Reads that settled before this started, such as a limit that ended while Rome was down.
  for (const provider of Object.keys(accounts.read()) as ProviderId[])
    onRead(provider, "refreshed");
  const unsubscribe = accounts.onChanged(onRead);

  return () => {
    stopped = true;
    unsubscribe();
    pending.clear();
  };
}
