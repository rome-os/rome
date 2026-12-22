// Collects every connected mailbox: takes each mail event, reads the mail
// through its connection, stores its metadata, and hands it on to whoever
// tells people about mail. Contract: docs/architecture/source-records.md.

import { withoutSessionActor } from "../access/session-actor.js";
import {
  type ActionOutcome,
  failure,
  type WatchSource,
  type WatchSources,
} from "../concierge/watch-sources.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import type { DeliveryAnswer } from "../events/deliveries.js";
import type { Event } from "../events/events.js";
import { createLogger } from "../logger.js";
import type { MailSubscriptions } from "./mail-subscriptions.js";

const log = createLogger("mail-collector");

/**
 * The mail event types read from the sources so far, kept so that mail
 * published after a restart, before the sources are read again, is taken.
 */
export const MAIL_TOPICS_SETTING_KEY = "mailCollectionTopics";
/** How long after boot the watches are restored, and how often after. */
const RESTORE_DELAY_MS = 60_000;
const RESTORE_INTERVAL_MS = 6 * 60 * 60_000;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A mail as its connection put it in the common shape. */
export type CollectedMail = Record<string, unknown>;

export interface MailCollectorDeps {
  sources: WatchSources;
  /** Each mail event is owed to the mail subscription until this collector takes it. */
  subscriptions: Pick<MailSubscriptions, "register" | "add" | "retryNow">;
  /** The mail event types kept under {@link MAIL_TOPICS_SETTING_KEY} before this boot. */
  topics: readonly string[];
  /**
   * Stores a mail's metadata and answers its record key, or null when the
   * mail was published before its connection was made: an earlier connection's,
   * whose records went when it was disconnected.
   */
  store(source: string, account: string, mail: CollectedMail, publishedAt?: Date): string | null;
  /** Hands on a stored mail. When it throws, the mail is delivered, stored and handed on again. */
  hand(
    source: WatchSource,
    account: string,
    mail: CollectedMail,
    recordKey: string,
  ): Promise<void> | void;
  settings: Pick<SettingsRepository, "set">;
}

export interface MailCollector {
  /** Whether this source is a mailbox it collects. */
  collects(source: WatchSource): boolean;
  /**
   * Subscribes every connected mailbox again, which also reads the mail a lost
   * announcement missed, and asks for the mail that waits. Runs after boot and
   * every six hours by itself. Call it when a mailbox's connection changes.
   */
  restore(): Promise<void>;
  stop(): void;
}

export function startMailCollector(deps: MailCollectorDeps): MailCollector {
  const { sources } = deps;

  /** A mailbox source Rome collects: one a provider shipped with Rome declares for collection. */
  const collects = (source: WatchSource) =>
    source.provider.firstParty === true && source.collection === "mail";
  /**
   * The event types of mail sources. They only grow: a provider that fails to
   * answer lists no sources, and mail published meanwhile must still be taken.
   */
  const mailTopics = new Set(deps.topics);
  const learnMailTopics = (watch: WatchSource[]) => {
    const before = mailTopics.size;
    for (const source of watch.filter(collects)) {
      for (const kind of source.kinds) {
        for (const trigger of kind.triggers) {
          try {
            deps.subscriptions.add(trigger.eventName);
            mailTopics.add(trigger.eventName);
          } catch (error) {
            // A watch can advance its cursor on startup. Keep this source
            // visible but prevent catch-up until a fresh read subscribes it.
            if (source.status === "ready") {
              source.status = "error";
              source.statusReason = "Mail collection could not subscribe to all events.";
            }
            log.warn("could not subscribe to mail topic", {
              topic: trigger.eventName,
              error: messageOf(error),
            });
          }
        }
      }
    }
    if (mailTopics.size === before) return;
    void deps.settings
      .set(MAIL_TOPICS_SETTING_KEY, [...mailTopics])
      .catch((error: unknown) =>
        log.warn("mail event types not kept", { error: messageOf(error) }),
      );
  };
  sources.inspect(learnMailTopics);

  /** The mailbox a mail event names, in lower case. */
  const mailboxOf = (event: Event) =>
    typeof event.data.emailAddress === "string" ? event.data.emailAddress.toLowerCase() : "";
  /** A mailbox that must be connected or reconnected, in the words core's mail reads use. */
  const NEEDS_CONNECTION = /\b[a-z_]+_(not_connected|connection_broken):/;

  /**
   * Collects one mail: the connection normalizes it, its metadata is stored,
   * then it is handed on. Taken only once both are done; a failure
   * throws, and the event is delivered again later.
   */
  const collectMailEvent = async (event: Event): Promise<DeliveryAnswer> => {
    const readsIt = (s: WatchSource) =>
      collects(s) && s.kinds.some((k) => k.triggers.some((t) => t.eventName === event.topic));
    const read = async (fresh: boolean) => (await sources.read(fresh, true)).watch.find(readsIt);
    const source = (await read(false)) ?? (await read(true));
    // Also when the provider did not answer: the event waits for it.
    if (!source) throw new Error(`No mail source reads ${event.topic} now`);
    // Not connected: the mail waits without reading anything, and a
    // connection change asks again (`restore`).
    if (source.status === "not_connected") return "not_yet";
    const account = source.account ?? mailboxOf(event);
    if (!account) return source.status === "ready" ? "rejected" : "not_yet";
    // A read that fails throws out of the connection's action, or answers an error.
    const outcome = await sources
      .run(
        source.provider,
        "normalize",
        {
          source: source.source,
          eventName: event.topic,
          payload: event.data,
          account,
          kinds: source.kinds.map((k) => k.kind),
        },
        // Delivered outside any action, one message per topic at a time, so it may wait for a worker.
        { omitFromRecord: ["payload"], whenWorkersBusy: "queue" },
      )
      .catch((error: unknown): ActionOutcome => ({ status: "error", error: messageOf(error) }));
    if (outcome.status !== "ok") {
      const error = failure(source.provider.actions.normalize, outcome);
      // The mailbox's mail waits until it is connected again, without counting a failure.
      if (NEEDS_CONNECTION.test(error)) {
        log.info("mail waits for its connection", { source: source.source });
        return "not_yet";
      }
      throw new Error(error);
    }
    const normalized = outcome.data as
      | { keep: false; reason: string }
      | { keep: true; event: CollectedMail }
      | undefined;
    if (!normalized?.keep) {
      log.info("mail not collected", {
        source: source.source,
        reason: normalized?.reason ?? "dropped",
      });
      return "rejected";
    }
    const recordKey = deps.store(source.source, account, normalized.event, event.publishedAt);
    if (recordKey === null) {
      log.info("mail of an earlier connection not collected", { source: source.source });
      return "rejected";
    }
    await deps.hand(source, account, normalized.event, recordKey);
    return "taken";
  };
  deps.subscriptions.register(collectMailEvent);

  const restore = async () => {
    const { watch } = await sources.read(true);
    // Mail owed while a connection was broken is asked for again now.
    deps.subscriptions.retryNow();
    for (const source of watch.filter(collects)) {
      if (source.status !== "ready" || !source.account) continue;
      const kinds = source.kinds.map((k) => k.kind);
      try {
        const outcome = await sources.run(source.provider, "ensure", {
          source: source.source,
          target: source.account,
          kinds,
          dryRun: false,
        });
        if (outcome.status !== "ok")
          throw new Error(failure(source.provider.actions.ensure, outcome));
        sources.markArmed(source, kinds);
      } catch (error) {
        log.warn("mail collection not restored", {
          source: source.source,
          error: messageOf(error),
        });
      }
    }
  };
  const runRestore = () =>
    void restore().catch((error: unknown) =>
      log.warn("mail collection not checked", { error: messageOf(error) }),
    );
  const first = withoutSessionActor(() => setTimeout(runRestore, RESTORE_DELAY_MS));
  const timer = withoutSessionActor(() => setInterval(runRestore, RESTORE_INTERVAL_MS));
  first.unref?.();
  timer.unref?.();

  return {
    collects,
    restore,
    stop() {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
