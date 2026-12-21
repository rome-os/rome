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
import {
  ConciergeBriefSchedules,
  BRIEF_ACTION,
  briefRoutineKey,
  briefRoutineTimes,
  canResumeBriefTimes,
} from "./brief-schedules.js";
import { parseFollowRules } from "./following.js";
import { collectBriefSources, type BriefSourceDeps } from "./brief-sources.js";
import { localBriefContext } from "./brief-time.js";
import type { BriefCandidate, BriefContext, BriefSlot } from "./brief.js";
import { createLogger } from "../logger.js";

const log = createLogger("concierge-brief");
export interface BriefInstallDeps {
  settings: Pick<SettingsRepository, "get" | "set">;
  routines: RoutinesRepository;
  routineRuns: RoutineRunsRepository;
  engine: Pick<RoutineEngine, "activate" | "deactivate">;
  actions: { register(action: Action): void };
  repository: ConciergeBriefsRepository;
  mail: ConciergeFollowItemsRepository;
  timezone(owner: string): Promise<string>;
  connections(): Promise<
    { id: string | null; state: string | null; kindLabel: string; connectionKind: string }[]
  >;
  calendar(context: BriefContext): Promise<BriefCandidate[]>;
  stoppedChats?: BriefSourceDeps["stoppedChats"];
}

async function askAboutPausedBriefs(
  service: ConciergeService,
  settings: BriefInstallDeps["settings"],
  canResume: boolean,
) {
  const key = "conciergeBriefPauseAsked:guardian";
  if (await settings.get(key)) return;
  const chatId = await service.ensureChatId("guardian");
  const id = "brief-pause-question:1:guardian";
  // A restart can fall between the message and the flag, even across a language change.
  if (!(await service.deps.webchatRepo.getReplyTarget(chatId, id))) {
    const language = await service.language();
    const chinese = language?.startsWith("zh");
    const content = canResume
      ? chinese
        ? "每日简报目前已暂停。要按原来的时间开启吗？回复「开启每日简报」即可。不回复就保持暂停。"
        : "Daily briefs are paused. Want to turn them on at the same times? Reply “Turn on daily briefs” or leave them paused by doing nothing."
      : chinese
        ? "每日简报目前已暂停。要开启的话，请选一个上午的时间，也可以再选一个晚间时间。不回复就保持暂停。"
        : "Daily briefs are paused. To turn them on, choose one morning time and, if you like, one evening time. If you don’t reply, they’ll stay paused.";
    await service.sayAsRome(chatId, { type: "text", content }, id);
  }
  await settings.set(key, true);
}

/** Installs only proactive briefs. Dream and a shared external-data layer are outside this feature. */
export async function prepareConciergeBriefs(
  service: ConciergeService,
  deps: BriefInstallDeps,
): Promise<{ apply(): Promise<void>; rezone(owner: string, zone: string): Promise<void> }> {
  const outsideAction = AsyncLocalStorage.snapshot();
  const schedules = new ConciergeBriefSchedules({
    settings: deps.settings,
    routines: deps.routines,
    engine: deps.engine,
    routineRuns: deps.routineRuns,
    ownerOfChat: (id) => service.ownerOfChat(id),
    timezone: deps.timezone,
  });
  const chats = await service.deps.webchatRepo.listSessions("all");
  const newInstance = !(await deps.settings.get("system.lastBootedVersion")) && chats.length === 0;
  // Everyone else, admins included, gets a routine when they turn briefs on.
  // Owners of legacy digests are found by prepare itself.
  const migratedDigest = Boolean(await deps.settings.get("conciergeBriefMigrationIntro:guardian"));
  const askedAboutPause = Boolean(await deps.settings.get("conciergeBriefPauseAsked:guardian"));
  const { digestTimes } = parseFollowRules(await deps.settings.get("conciergeFollowing"));
  const migration = await schedules.prepare(
    [{ owner: "guardian", existing: migratedDigest || askedAboutPause }],
    digestTimes,
  );
  if (!migration.mailLifecycleSeeded) {
    if (!newInstance) {
      const existingOwners = new Set<string>(["guardian"]);
      for (const chat of chats) {
        if (chat.appId) continue;
        const owner = await service.ownerOfLiveChat(chat.id);
        if (owner) existingOwners.add(owner);
      }
      for (const view of await deps.connections()) {
        if (!view.id) continue;
        for (const owner of existingOwners) {
          const key = `mailAutoFollow:${owner}:${view.id}`;
          if (!(await deps.settings.get(key))) await deps.settings.set(key, { outcome: "legacy" });
        }
      }
    }
    migration.mailLifecycleSeeded = true;
    await deps.settings.set("conciergeBriefs", migration);
  }
  const canPublish = async (context: BriefContext): Promise<boolean> => {
    const quietUntil = await service.following.quietUntil(Date.now(), context.owner);
    if (quietUntil !== null && quietUntil > Date.now()) return false;
    if (context.slot === "now") return true;
    const row = await deps.routines.findByKey(briefRoutineKey(context.owner, context.slot));
    return row?.actionName === BRIEF_ACTION && row.enabled === true;
  };
  const runtime = new ConciergeBriefRuntime({
    repository: deps.repository,
    mainChat: (owner) => service.ensureChatId(owner),
    canPublish,
    collect: (context) =>
      collectBriefSources(
        {
          service,
          mail: deps.mail,
          routines: deps.routines,
          routineRuns: deps.routineRuns,
          connections: deps.connections,
          calendar: deps.calendar,
          stoppedChats: deps.stoppedChats,
          legacyCutoff: migration.cutoff,
          settings: deps.settings,
          mailPolicy: async (source, target, owner, kind, exit) => {
            const stored = (await deps.settings.get("conciergeFollowing")) as {
              follows?: {
                source: string;
                target: string;
                owner?: string;
                kinds: string[];
                preference?: string | null;
                delivery?: { now: boolean; digest: boolean };
              }[];
            } | null;
            const retired = (await deps.settings.get("conciergeRetiredDelivery")) as typeof stored;
            const follow = [...(stored?.follows ?? []), ...(retired?.follows ?? [])].find(
              (item) =>
                item.source === source &&
                item.target === target &&
                (item.owner ?? "guardian") === owner,
            );
            return {
              allowed:
                !!follow &&
                follow.kinds.includes(kind) &&
                (exit === "now"
                  ? follow.delivery?.now !== false
                  : follow.delivery?.digest !== false),
              preference: follow?.preference ?? null,
              nowAllowed: follow?.delivery?.now !== false,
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
            ? "Mail alerts"
            : context.slot === "morning"
              ? "Morning brief"
              : "Evening brief",
      }),
    messageExists: async (chatId, id) =>
      (await service.deps.webchatRepo.getReplyTarget(chatId, id))?.role === "assistant",
    onPublished: async (_context, items) => {
      const ids = new Set(items.map((item) => item.id));
      for (const item of items) {
        const match = /^task:([^:]+):no_response:(\d+)$/.exec(item.id);
        if (match)
          await service.deps.tasks.repo.markNoResponseVersionListed(match[1]!, Number(match[2]));
      }
      await deps.mail.publishedEvents(
        _context.owner,
        [...ids].filter((id) => id.startsWith("mail:")).map((id) => id.slice(5)),
        new Date(),
      );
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
    rezone: (owner, zone) => schedules.rezone(owner, zone),
    apply: async () => {
      await schedules.apply();
      const state = await schedules.state();
      if (!state) return;
      for (const owner of Object.keys(state.owners)) {
        await sweepHeld(owner);
        if (state.owners[owner]?.phase !== "legacy")
          await deps.mail.expireBriefItems(owner, new Date(Date.now() - 14 * 86400000));
        await runtime.reconcile(
          localBriefContext(owner, "morning", await deps.timezone(owner), Date.now()),
        );
      }
      const guardian = state.owners.guardian;
      if (
        !migratedDigest &&
        guardian?.phase === "active" &&
        !guardian.old.length &&
        !guardian.pausedByOwner
      ) {
        const row = await deps.routines.findByKey(briefRoutineKey("guardian"));
        const times =
          row?.actionName === BRIEF_ACTION && !row.enabled ? briefRoutineTimes(row) : null;
        if (times?.length) {
          await askAboutPausedBriefs(service, deps.settings, canResumeBriefTimes(times)).catch(
            (error) => log.warn("could not ask about paused briefs", { error: String(error) }),
          );
        }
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
        const text = language?.startsWith("zh")
          ? `邮件汇总已换成跨来源简报。${times.length ? `仍按你的设置在 ${times.join("、")} 运行，只说要紧的，无事不发。` : "简报保持暂停。"}邮件的即时提醒和汇总偏好不变。你可以随时说暂停简报。`
          : `Mail digests are now cross-source briefs. ${times.length ? `Your schedule stays ${times.join(" and ")}, with only what matters and silence when nothing is worth saying.` : "Your briefs remain paused."} Your immediate-mail and summary preferences are unchanged. Say pause briefs to stop them.`;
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
