// Turns on what a new mailbox gets by itself, once, for the mailboxes connected
// before Rome did that. Contract: docs/architecture/concierge-briefs.md#mailboxes-connected-before-alerts-started-by-themselves.

import { v7 as uuidv7 } from "uuid";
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
  /** What the guardian has yet to read of it. */
  notice?: { id: string; chatId: string; content: string };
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
   * Whether anyone has a say on this mailbox already, as far as Rome kept it.
   * One followed once and not now is one they stopped, since a stop from Tasks
   * leaves no record of its own. One a member has a record of may be theirs,
   * and its mail is not for the guardian's chat.
   */
  const chosen = async (mailbox: WatchSource, state: BriefScheduleState): Promise<boolean> => {
    const { follows } = await readFollowing(settings);
    const kept = [follows, settingsOfLegacyFollows(state.legacyFollowing, null)]
      .flatMap((each) => Object.values(each))
      .flatMap((settingsOfOne) => Object.entries(settingsOfOne))
      .map(([key, { target }]) => ({ source: key.split(":", 1)[0], target }));
    const { follow, unfollow } = CONCIERGE_FOLLOWING_ACTIONS;
    const asked = (
      await Promise.all([follow, unfollow].map((name) => executions.findByAction(name, 10_000)))
    )
      .flat()
      .filter(({ status }) => status === "success")
      .map(({ args }) => (args ?? {}) as { source?: string; target?: string });
    const about = ({ source, target }: { source?: string; target?: string }) =>
      (source?.trim() === COMPOSIO_GMAIL ? "google" : source?.trim()) === mailbox.source &&
      (!target?.trim() || target.trim().toLowerCase() === mailbox.account?.toLowerCase());
    // The card that offered alerts on connecting, before they started by themselves. It came
    // once per account, so a mailbox connected again has only the card of its first connection.
    const { offers } = (state.legacySuggestions ?? {}) as {
      offers?: { kind?: string; owner?: string; outcome?: string }[];
    };
    const answered = offers?.some(
      ({ kind, owner = GUARDIAN_OWNER, outcome }) =>
        kind === mailbox.source &&
        (owner !== GUARDIAN_OWNER || outcome === "skipped" || outcome === "accepted"),
    );
    return answered === true || [...kept, ...asked].some(about);
  };

  const run = async (): Promise<void> => {
    const settled = (await settings.get<Settled>(MAIL_DEFAULTS_KEY)) ?? {
      briefs: false,
      mailboxes: [],
    };
    await tell(settled);
    const state = await briefs.state();
    const ready = (await deps.sources.read()).filter(({ status }) => status === "ready");
    if (!state || ready.length === 0) return;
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
    const mailboxes = [...settled.mailboxes];
    const followed: string[] = [];
    for (const { id, mailbox } of older) {
      try {
        const on = await service.following.followUnless(
          // As connecting it does, whatever a mailbox it takes over was set to.
          {
            source: mailbox.source,
            target: mailbox.account,
            kinds: { new_mail: true },
            delivery: { now: true, digest: true },
            chatId,
          },
          () => chosen(mailbox, state),
        );
        if (on) followed.push(mailbox.label);
        mailboxes.push(id);
      } catch (error) {
        log.warn("mail alerts not turned on, tried again later", {
          source: mailbox.source,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const briefTimes = settled.briefs ? null : await briefs.startUnlessPaused(GUARDIAN_OWNER);
    const next: Settled = { briefs: true, mailboxes };
    if (briefTimes || followed.length > 0) {
      const language = await service.language().catch(() => null);
      const content = turnedOn(language, briefTimes, [...new Set(followed)]);
      next.notice = { id: `mail-defaults:${uuidv7()}`, chatId, content };
      log.info("mail defaults turned on", {
        briefs: briefTimes !== null,
        mailboxes: followed.length,
      });
    }
    await settings.set(MAIL_DEFAULTS_KEY, next);
    await tell(next);
  };

  /** Says what is owed. The same id and words again post nothing new. */
  const tell = async ({ notice, ...settled }: Settled): Promise<void> => {
    if (!notice) return;
    const { id, chatId, content } = notice;
    await service.sayAsRome(chatId, { type: "text", content }, id);
    await settings.set(MAIL_DEFAULTS_KEY, settled);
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
