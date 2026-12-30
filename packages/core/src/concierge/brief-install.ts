import { dailyClockTimes } from "@rome/api-types/daily-clock-times";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Action } from "../apps/actions/types.js";
import type { ConciergeService } from "./service.js";
import type { ConciergeBriefsRepository } from "../db/repositories/concierge-briefs.js";
import type { ConciergeFollowItemsRepository } from "../db/repositories/concierge-follow-items.js";
import type { RoutinesRepository } from "../db/repositories/routines.js";
import type { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import type { RoutineEngine } from "../routines/engine.js";
import type { SettingsRepository } from "../db/repositories/settings.js";
import { sessionOwnerKey } from "../access/session-actor.js";
import { actingActor } from "../apps/actions/context.js";
import { wallClock } from "../personal-data/domain/zoned-time.js";
import { ConciergeBriefRuntime } from "./brief-runtime.js";
import { HELD_BRIEF_KEY_PREFIX } from "../routines/synced-routine-key.js";
import { ConciergeBriefSchedules, BRIEF_ACTION, briefRoutineKey } from "./brief-schedules.js";
import { readFollowing, settingOfItem } from "./follow-settings.js";
import { type BriefMailDeps, briefMailSettled } from "./brief-mail.js";
import { collectBriefSources, type BriefSourceDeps } from "./brief-sources.js";
import { localBriefContext } from "./brief-time.js";
import type { BriefCandidate, BriefContext, BriefSlot } from "./brief.js";
import { createLogger } from "../logger.js";

const log = createLogger("concierge-brief");
export interface BriefInstallDeps {
  settings: Pick<SettingsRepository, "get" | "set" | "update">;
  routines: RoutinesRepository;
  routineRuns: RoutineRunsRepository;
  engine: Pick<RoutineEngine, "activate" | "deactivate">;
  actions: { register(action: Action): void };
  repository: ConciergeBriefsRepository;
  mail: ConciergeFollowItemsRepository;
  mailboxes: BriefMailDeps["mailboxes"];
  pull: BriefMailDeps["pull"];
  timezone(owner: string): Promise<string>;
  connections(): Promise<
    { id: string | null; state: string | null; kindLabel: string; connectionKind: string }[]
  >;
  calendar(context: BriefContext): Promise<BriefCandidate[]>;
  stoppedChats?: BriefSourceDeps["stoppedChats"];
}

/** The digest times an earlier build kept with the guardian's following rules, if any. */
function storedDigestTimes(stored: unknown): string[] | undefined {
  const times = (stored as { digestTimes?: unknown } | null)?.digestTimes;
  return Array.isArray(times) &&
    times.length > 0 &&
    times.every((time) => typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time))
    ? times
    : undefined;
}

/**
 * What an owner reads once briefs replaced their digest: the times briefs run
 * at, none while paused, and `changed`, the new times when the old did not fit.
 */
function briefsReplacedDigest(
  language: string | null | undefined,
  times: readonly string[],
  changed: readonly string[] | null,
): string {
  if (language?.startsWith("zh")) {
    const schedule = times.length
      ? changed
        ? `简报每天最多早上、晚上各一次，早上那次固定有，和你原来的汇总时间对不上，所以时间改成了每天 ${times.join("、")}。只说要紧的，无事不发。`
        : `仍按你的设置在 ${times.join("、")} 运行，只说要紧的，无事不发。`
      : `简报保持暂停。${changed ? `原来的汇总时间对不上，以后打开会在每天 ${changed.join("、")} 运行。` : ""}`;
    return `邮件汇总已换成跨来源简报。${schedule}邮件的即时提醒和汇总偏好不变。${changed ? "想换时间或暂停简报，跟我说一声就行。" : "你可以随时说暂停简报。"}`;
  }
  const schedule = times.length
    ? changed
      ? `A brief comes at most once in the morning and once in the evening, and always in the morning. Your old digest times did not fit that, so briefs now run daily at ${times.join(" and ")}, with only what matters and silence when nothing is worth saying.`
      : `Your schedule stays ${times.join(" and ")}, with only what matters and silence when nothing is worth saying.`
    : `Your briefs remain paused.${changed ? ` Your old digest times did not fit, so once you turn briefs on they run daily at ${changed.join(" and ")}.` : ""}`;
  return `Mail digests are now cross-source briefs. ${schedule} Your immediate-mail and summary preferences are unchanged. ${changed ? "Tell me to change the times or pause briefs." : "Say pause briefs to stop them."}`;
}

/** Installs only proactive briefs. Dream and a shared external-data layer are outside this feature. */
export async function prepareConciergeBriefs(
  service: ConciergeService,
  deps: BriefInstallDeps,
): Promise<{
  schedules: ConciergeBriefSchedules;
  apply(): Promise<void>;
  rezone(owner: string, zone: string): Promise<void>;
}> {
  const outsideAction = AsyncLocalStorage.snapshot();
  const schedules = new ConciergeBriefSchedules({
    settings: deps.settings,
    routines: deps.routines,
    engine: deps.engine,
    routineRuns: deps.routineRuns,
    ownerOfChat: (id) => service.ownerOfChat(id),
    timezone: deps.timezone,
  });
  // Everyone else, admins included, gets a routine when they turn briefs on.
  // Owners of the digests that briefs replace are found by prepare itself.
  const migratedDigest = Boolean(await deps.settings.get("conciergeBriefMigrationIntro:guardian"));
  // A past question can be the only record of a pause. It is not a request to resume.
  const askedAboutPause = Boolean(await deps.settings.get("conciergeBriefPauseAsked:guardian"));
  const migration = await schedules.prepare(
    [{ owner: "guardian", existing: migratedDigest || askedAboutPause }],
    storedDigestTimes(await deps.settings.get("conciergeFollowing")),
  );
  const canPublish = async (context: BriefContext): Promise<boolean> => {
    const quietUntil = await service.following.quietUntil(Date.now(), context.owner);
    if (quietUntil !== null && quietUntil > Date.now()) return false;
    if (context.slot === "now") return true;
    const row = await deps.routines.findByKey(briefRoutineKey(context.owner, context.slot));
    return row?.actionName === BRIEF_ACTION && row.enabled === true;
  };
  const mail: BriefMailDeps = {
    mailboxes: deps.mailboxes,
    pull: deps.pull,
    marks: deps.mail,
    settings: deps.settings,
    follow: async (owner, source, address) => {
      const { follows } = await readFollowing(deps.settings);
      const settings =
        address === undefined
          ? Object.entries(follows[owner] ?? {}).flatMap(([key, setting]) =>
              key === source || key.startsWith(`${source}:`) ? setting : [],
            )
          : [settingOfItem(follows, owner, { source, target: address })];
      return settings.find((setting) => setting?.digest && !setting.off && !setting.ended);
    },
  };
  const runtime = new ConciergeBriefRuntime({
    repository: deps.repository,
    mainChat: (owner) => service.ensureChatId(owner),
    canPublish,
    collect: (context) =>
      collectBriefSources(
        {
          service,
          alerts: deps.mail,
          mail,
          routines: deps.routines,
          routineRuns: deps.routineRuns,
          connections: deps.connections,
          calendar: deps.calendar,
          stoppedChats: deps.stoppedChats,
          settings: deps.settings,
          mailPolicy: async (source, target, owner, exit) => {
            const { follows } = await readFollowing(deps.settings);
            const setting = settingOfItem(follows, owner, { source, target });
            return {
              allowed: !!setting && !setting.off && setting[exit === "now" ? "now" : "digest"],
              preference: setting?.preference ?? null,
            };
          },
        },
        context,
      ),
    turn: (chatId, prompt, runId, context) =>
      service.runSystemTurn(chatId, prompt, {
        quiet: true,
        sharedContext: { conciergeBriefRun: runId },
        pushLevel: context.slot === "now" ? "active" : "passive",
        tierSource: "event",
        inputLabel:
          context.slot === "now"
            ? "Alerts"
            : context.slot === "morning"
              ? "Morning brief"
              : "Evening brief",
      }),
    messageExists: async (chatId, id) =>
      (await service.deps.webchatRepo.getReplyTarget(chatId, id))?.role === "assistant",
    onSettled: async (context, items) => {
      for (const item of items) {
        const match = /^task:([^:]+):no_response:(\d+)$/.exec(item.id);
        if (match)
          await service.deps.tasks.repo.markNoResponseVersionListed(match[1]!, Number(match[2]));
      }
      await deps.mail.settledEvents(
        context.owner,
        items.flatMap(({ id }) => (id.startsWith("mail:") ? id.slice(5) : [])),
        new Date(),
      );
      if (context.mail) await briefMailSettled(mail, context.owner, context.mail);
    },
  });
  service.briefPublisher = runtime;
  service.briefSchedules = schedules;
  service.deliverImportant = async (items, owner, chatId) => {
    if (items.some((item) => item.ownerKey !== owner))
      throw new Error("An important batch crossed owners");
    const context = {
      ...localBriefContext(owner, "morning", await deps.timezone(owner), Date.now()),
      slot: "now" as const,
    };
    await runtime.run(context, {
      chatId,
      candidateIds: new Set(items.map((item) => `mail:${item.eventId}`)),
      runKey: JSON.stringify([owner, "now", items.map((item) => item.eventId).sort()]),
    });
    return true;
  };

  const sweepHeld = async (owner: string) => {
    for (const held of await deps.routines.findAll()) {
      if (
        !held.enabled &&
        held.key?.startsWith(HELD_BRIEF_KEY_PREFIX) &&
        (held.args as { owner?: string })?.owner === owner
      )
        await deps.routines.deleteIfNoActiveRuns(held.id);
    }
  };

  deps.actions.register({
    config: {
      name: BRIEF_ACTION,
      type: "system",
      visibility: "explicit",
      description: "Internal: runs an owner's morning or evening proactive brief.",
      complexity: "simple",
      speed: "slow",
      reliability: "high",
      sideEffects: "write",
    },
    execute: async (args) => {
      try {
        const owner = typeof args.owner === "string" ? args.owner : "guardian";
        const actor = await actingActor();
        // Only the brief's owner runs it. Whoever owns nothing, such as a
        // community account, which is no person, runs no one's brief.
        if (actor && sessionOwnerKey(actor) !== owner)
          throw new Error("Only the owner of the brief runs it");
        await sweepHeld(owner);
        const row = await deps.routines.findByKey(briefRoutineKey(owner));
        if (!row?.enabled || row.actionName !== BRIEF_ACTION)
          return { status: "ok", data: { skipped: "paused" } };
        const trigger = row.trigger as { tzMode?: string; tzid: string; localTime: string };
        const timeZone = trigger.tzMode === "fixed" ? trigger.tzid : await deps.timezone(owner);
        const payload = args.__triggerPayload as { scheduledTime?: string } | undefined;
        const intendedAt = payload?.scheduledTime ? Date.parse(payload.scheduledTime) : Date.now();
        if (!Number.isFinite(intendedAt)) throw new Error("Invalid intended occurrence");
        const clock = wallClock(intendedAt, timeZone);
        const intendedTime = `${String(clock.hour).padStart(2, "0")}:${String(clock.minute).padStart(2, "0")}`;
        const slot =
          args.slot === "morning" || args.slot === "evening"
            ? args.slot
            : intendedTime < "12:00"
              ? "morning"
              : "evening";
        const morningTime =
          dailyClockTimes((row.trigger as { rrule: string }).rrule, trigger.localTime)?.find(
            (time) => time < "12:00",
          ) ?? "09:00";
        const context = localBriefContext(
          owner,
          slot,
          timeZone,
          Date.now(),
          typeof args.localDate === "string"
            ? args.localDate
            : `${clock.year}-${String(clock.month).padStart(2, "0")}-${String(clock.day).padStart(2, "0")}`,
          morningTime,
        );
        return await outsideAction(async () => {
          const quietUntil = await service.following.quietUntil(Date.now(), owner);
          if (quietUntil !== null && quietUntil > Date.now()) {
            const clock = wallClock(quietUntil, timeZone);
            const date = `${clock.year}-${String(clock.month).padStart(2, "0")}-${String(clock.day).padStart(2, "0")}`;
            const localTime = `${String(clock.hour).padStart(2, "0")}:${String(clock.minute).padStart(2, "0")}`;
            const key = `${HELD_BRIEF_KEY_PREFIX}${JSON.stringify([owner, context.localDate, slot, quietUntil])}`;
            if (!(await deps.routines.findByKey(key))) {
              const id = await deps.routines.create({
                key,
                name: "Brief after quiet hours",
                actionName: BRIEF_ACTION,
                args: { owner, slot, localDate: context.localDate, resumeAt: quietUntil },
                chatId: null,
                createdBy: { owner },
                trigger: { type: "schedule", date, localTime, tzid: timeZone, tzMode: "fixed" },
              });
              const held = await deps.routines.findById(id);
              if (held)
                await deps.engine.activate({
                  id: held.id,
                  name: held.name,
                  key,
                  enabled: true,
                  actionName: BRIEF_ACTION,
                  args: { owner, slot, localDate: context.localDate, resumeAt: quietUntil },
                  trigger: held.trigger as {
                    type: "schedule";
                    date: string;
                    localTime: string;
                    tzid: string;
                    tzMode: "fixed";
                  },
                  createdAt: held.createdAt,
                });
            }
            return { status: "ok" as const, data: { heldUntil: quietUntil } };
          }
          const data = await runtime.run(context);
          return { status: "ok" as const, data };
        });
      } catch (error) {
        log.warn("brief run failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return { status: "error", error: error instanceof Error ? error.message : String(error) };
      }
    },
  });
  return {
    schedules,
    rezone: (owner, zone) => schedules.rezone(owner, zone),
    apply: async () => {
      await schedules.apply();
      const state = await schedules.state();
      if (!state) return;
      await deps.mail.expireBriefItems(new Date(Date.now() - 14 * 86400000));
      for (const owner of Object.keys(state.owners)) {
        await sweepHeld(owner);
        await runtime.reconcile(
          localBriefContext(owner, "morning", await deps.timezone(owner), Date.now()),
        );
      }
      for (const [owner, migration] of Object.entries(state.owners)) {
        if (migration.phase !== "active" || migration.old.length === 0) continue;
        const key = `conciergeBriefMigrationIntro:${owner}`;
        if (await deps.settings.get(key)) continue;
        const row = await deps.routines.findByKey(briefRoutineKey(owner));
        const trigger = row?.trigger as { rrule: string; localTime: string } | undefined;
        const times =
          row?.enabled && trigger ? (dailyClockTimes(trigger.rrule, trigger.localTime) ?? []) : [];
        const language = await service.language().catch(() => null);
        const text = briefsReplacedDigest(
          language,
          times,
          migration.timesChanged ? migration.times : null,
        );
        await service.sayAsRome(
          await service.ensureChatId(owner),
          { type: "text", content: text },
          `brief-migration:1:${owner}`,
        );
        await deps.settings.set(key, true);
      }
    },
  };
}
