// Turns on what a new mailbox gets by itself, once, for the mailboxes connected
// before Rome did that. Contract: docs/architecture/concierge-briefs.md#mailboxes-connected-before-alerts-started-by-themselves.

import { type SessionActor, sessionOwnerKey } from "../access/session-actor.js";
import type { ActionExecutionsRepository } from "../apps/repositories/action-executions.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import { createLogger } from "../logger.js";
import { GUARDIAN_OWNER } from "../webchat/owner.js";
import type { BriefScheduleState, ConciergeBriefSchedules } from "./brief-schedules.js";
import { readFollowing, settingsOfLegacyFollows } from "./follow-settings.js";
import type { ConciergeService } from "./service.js";
import { COMPOSIO_GMAIL, CONCIERGE_FOLLOWING_ACTIONS } from "./service-follows.js";
import type { WatchSource, WatchSources } from "./watch-sources.js";

const log = createLogger("mail-defaults");

export const MAIL_DEFAULTS_KEY = "conciergeMailDefaults";

/** What needs no more looking at, whether or not it was turned on. */
interface Settled {
  briefs: boolean;
  /** By connection. One that is broken now is settled once it works again. */
  mailboxes: string[];
}

/** A mailbox connected before connecting one turned on its alerts. */
interface Older {
  id: string;
  mailbox: WatchSource;
}

export interface MailDefaultsDeps {
  settings: Pick<SettingsRepository, "get" | "set">;
  sources: Pick<WatchSources, "read">;
  briefs: Pick<ConciergeBriefSchedules, "state" | "startUnlessPaused">;
  service: Pick<ConciergeService, "ensureChatId" | "following" | "language" | "sayAsRome">;
  executions: Pick<ActionExecutionsRepository, "findByAction">;
  connectedAt(connectionId: string): Date | undefined;
}

/** What the guardian reads once: what Rome turned on, and how to turn it off. */
function turnedOn(
  language: string | null,
  briefTimes: readonly string[] | null,
  mailboxes: readonly string[],
): string {
  const zh = language?.startsWith("zh") === true;
  const lines: string[] = [];
  if (briefTimes)
    lines.push(
      zh
        ? `每日简报已为你开启，每天 ${briefTimes.join("、")}，只说要紧的，没事不发。不想收就说「暂停简报」。`
        : `Daily briefs are now on, every day at ${briefTimes.join(" and ")}, with only what matters and silence when nothing does. Say "pause briefs" to stop them.`,
    );
  if (mailboxes.length > 0)
    lines.push(
      zh
        ? `${mailboxes.join("、")} 的邮件提醒已为你开启，来了重要邮件我会马上告诉你。不想收就说「别提醒我邮件了」。`
        : `Mail alerts are now on for ${mailboxes.join(" and ")}: I'll tell you when important mail arrives. Say "stop mail alerts" to turn them off.`,
    );
  return lines.join("\n\n");
}

/** Call the returned function after each read of the mailboxes. Calls take turns, and none throws. */
export function createMailDefaults(deps: MailDefaultsDeps): () => Promise<void> {
  const { settings, briefs, service, executions } = deps;

  /**
   * Whether the guardian chose about this mailbox before, as far as Rome kept
   * it. One they followed once and do not follow now is one they stopped,
   * since a stop from Tasks leaves no record of its own.
   */
  const chosen = async ({ id, mailbox }: Older, state: BriefScheduleState): Promise<boolean> => {
    const { follows } = await readFollowing(settings);
    const legacy = settingsOfLegacyFollows(state.legacyFollowing, null);
    const kept = [follows, legacy].flatMap((each) =>
      Object.entries(each[GUARDIAN_OWNER] ?? {}).map(([key, { target }]) => ({
        source: key.split(":", 1)[0],
        target,
      })),
    );
    const { follow, unfollow } = CONCIERGE_FOLLOWING_ACTIONS;
    const asked = (
      await Promise.all([follow, unfollow].map((name) => executions.findByAction(name, 10_000)))
    )
      .flat()
      .filter(
        ({ status, actor }) =>
          status === "success" &&
          (sessionOwnerKey(actor as SessionActor | undefined) ?? GUARDIAN_OWNER) === GUARDIAN_OWNER,
      )
      .map(({ args }) => (args ?? {}) as { source?: string; target?: string });
    const about = ({ source, target }: { source?: string; target?: string }) =>
      (source === COMPOSIO_GMAIL ? "google" : source) === mailbox.source &&
      (!target || target.toLowerCase() === mailbox.account?.toLowerCase());
    // The card that offered alerts on connecting, before they started by themselves.
    const { offers } = (state.legacySuggestions ?? {}) as {
      offers?: { connectionId?: string; outcome?: string }[];
    };
    const answered = offers?.some(
      ({ connectionId, outcome }) =>
        connectionId === id && (outcome === "skipped" || outcome === "accepted"),
    );
    return answered === true || [...kept, ...asked].some(about);
  };

  const run = async (): Promise<void> => {
    const state = await briefs.state();
    const ready = (await deps.sources.read()).filter(({ status }) => status === "ready");
    if (!state || ready.length === 0) return;
    const settled = (await settings.get<Settled>(MAIL_DEFAULTS_KEY)) ?? {
      briefs: false,
      mailboxes: [],
    };
    // A mailbox connected after `cutoff` had its alerts turned on by connecting it.
    const older = ready.flatMap((mailbox): Older[] => {
      const id = mailbox.connectionId;
      const at = id && deps.connectedAt(id);
      return id && at && at.getTime() < state.cutoff && !settled.mailboxes.includes(id)
        ? [{ id, mailbox }]
        : [];
    });
    if (settled.briefs && older.length === 0) return;

    const chatId = await service.ensureChatId(GUARDIAN_OWNER);
    const briefTimes = settled.briefs ? null : await briefs.startUnlessPaused(GUARDIAN_OWNER);
    const mailboxes = [...settled.mailboxes];
    const followed: string[] = [];
    for (const { id, mailbox } of older) {
      try {
        if (!(await chosen({ id, mailbox }, state))) {
          // As connecting it does, whatever a mailbox it takes over was set to.
          await service.following.follow({
            source: mailbox.source,
            target: mailbox.account,
            kinds: { new_mail: true },
            delivery: { now: true, digest: true },
            chatId,
          });
          followed.push(mailbox.label);
        }
        mailboxes.push(id);
      } catch (error) {
        log.warn("mail alerts not turned on, tried again later", {
          source: mailbox.source,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await settings.set(MAIL_DEFAULTS_KEY, { briefs: true, mailboxes } satisfies Settled);
    if (!briefTimes && followed.length === 0) return;
    log.info("mail defaults turned on", {
      briefs: briefTimes !== null,
      mailboxes: followed.length,
    });
    const language = await service.language().catch(() => null);
    await service.sayAsRome(chatId, {
      type: "text",
      content: turnedOn(language, briefTimes, followed),
    });
  };

  let tail: Promise<void> = Promise.resolve();
  return () => {
    tail = tail.then(run).catch((error: unknown) =>
      log.warn("mail defaults not looked at", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    return tail;
  };
}
