import { dailyClockTimes, dailyRuleForTimes } from "@rome/api-types/daily-clock-times";
import type { SettingsRepository } from "../db/repositories/settings.js";
import { type RoutinesRepository, toRoutine } from "../db/repositories/routines.js";
import type { ScheduleTrigger } from "../routines/types.js";
import type { RoutineEngine } from "../routines/engine.js";
import type { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import {
  BRIEF_KEY_PREFIX,
  HELD_BRIEF_KEY_PREFIX,
  OLD_DIGEST_KEY_PREFIX,
} from "../routines/synced-routine-key.js";
import { sessionOwnerKey, type SessionActor } from "../access/session-actor.js";
import { wallClock } from "../personal-data/domain/zoned-time.js";
import { mainChatIdOf } from "./main-chat.js";

export const BRIEF_SETTINGS_KEY = "conciergeBriefs";
export const BRIEF_ACTION = "core:concierge_brief";
const prefix = (owner: string) =>
  `${BRIEF_KEY_PREFIX}${owner === "guardian" ? "" : `${mainChatIdOf(owner)}:`}`;
export const briefRoutineKey = (owner: string, _oldSlot?: "morning" | "evening"): string =>
  `${prefix(owner)}daily`;
/** An old digest routine. Its key alone proves nothing, since a caller may give any routine that prefix. */
const isOldDigest = (row: { key?: string | null; actionName: string }): boolean =>
  row.actionName === "core:concierge_digest" && !!row.key?.startsWith(OLD_DIGEST_KEY_PREFIX);
const DEFAULT_TIMES = ["09:00", "18:00"];

function canResumeBriefTimes(times: readonly string[]): boolean {
  return times.filter((time) => time < "12:00").length === 1 && times.length <= 2;
}

/** The brief times nearest to `times`: the first of the morning, always one, and the last after noon. */
function fitBriefTimes(times: readonly string[]): string[] {
  const sorted = [...times].sort();
  const morning = sorted.find((time) => time < "12:00") ?? DEFAULT_TIMES[0]!;
  const evening = sorted.filter((time) => time >= "12:00").at(-1);
  return evening ? [morning, evening] : [morning];
}

type RoutineRow = NonNullable<Awaited<ReturnType<RoutinesRepository["findById"]>>>;
function briefRoutineTimes(row: Pick<RoutineRow, "trigger">): string[] | null {
  const trigger = row.trigger as ScheduleTrigger;
  try {
    return trigger.type === "schedule" && !trigger.date && trigger.rrule
      ? dailyClockTimes(trigger.rrule, trigger.localTime)
      : null;
  } catch {
    return null;
  }
}

/** Whether a rule fires every day: nothing in it but its clock times. */
const everyDay = (rrule = ""): boolean =>
  rrule
    .toUpperCase()
    .replace(/^RRULE:/, "")
    .split(";")
    .every((field) => /^(FREQ=DAILY|INTERVAL=1|(BYHOUR|BYMINUTE|BYSETPOS)=.*)$/.test(field));

type OldRoutine = { id: string; key: string; enabled: boolean; trigger: unknown };
interface OwnerMigration {
  phase: "planned" | "active";
  times: string[];
  /** The digest this replaced ran on a schedule that briefs do not have, so `times` differ from it. */
  timesChanged?: true;
  enabled: boolean;
  ownerZone: string;
  pausedByOwner?: boolean;
  pinned?: boolean;
  trigger?: ScheduleTrigger;
  old: OldRoutine[];
}
export interface BriefScheduleState {
  version: 2;
  cutoff: number;
  owners: Record<string, OwnerMigration>;
  /** Set once the paused rows made for people who never turned briefs on are gone. */
  unusedBriefsRemoved?: boolean;
  legacyFollowing?: unknown;
  legacySuggestions?: unknown;
}
export interface BriefScheduleDeps {
  settings: Pick<SettingsRepository, "get" | "set">;
  routines: Pick<
    RoutinesRepository,
    "findAll" | "findByKey" | "findById" | "create" | "update" | "deleteIfNoActiveRuns"
  >;
  engine: Pick<RoutineEngine, "activate" | "deactivate">;
  routineRuns: Pick<RoutineRunsRepository, "findByRoutineId">;
  ownerOfChat(chatId: string): Promise<string | null>;
  timezone(owner: string): Promise<string>;
  now?: () => number;
}

/**
 * Turns the digest routines of earlier builds into daily briefs. One routine owns both fires.
 * Only the guardian and the owners of such digests get a routine at boot; anyone else gets
 * one when they turn briefs on.
 */
export class ConciergeBriefSchedules {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private deps: BriefScheduleDeps) {}
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => {});
    return result;
  }
  async state(): Promise<BriefScheduleState | null> {
    const value = (await this.deps.settings.get(BRIEF_SETTINGS_KEY)) as BriefScheduleState | null;
    return value?.version === 2 ? value : null;
  }
  private async ownerOf(row: RoutineRow): Promise<string | null> {
    const creator = sessionOwnerKey(row.createdBy as SessionActor);
    if (creator) return creator;
    if (row.chatId) {
      const owner = await this.deps.ownerOfChat(row.chatId);
      if (owner) return owner;
    }
    return /^concierge-digest:\d{2}:\d{2}$/.test(row.key ?? "") ? "guardian" : null;
  }
  private async plan(
    owner: string,
    existing: boolean,
    rows: RoutineRow[],
  ): Promise<OwnerMigration> {
    const zone = await this.deps.timezone(owner);
    const old = rows.map((row) => ({
      id: row.id,
      key: row.key!,
      enabled: row.enabled ?? true,
      trigger: row.trigger,
    }));
    const base: OwnerMigration = {
      phase: "planned",
      times: DEFAULT_TIMES,
      enabled: !existing,
      ownerZone: zone,
      old,
    };
    if (!rows.length) return base;
    // A row that runs at no time of day says nothing about when briefs should run, so none start.
    const scheduled = rows.filter((row) => (row.trigger as ScheduleTrigger).type === "schedule");
    if (!scheduled.length) return { ...base, enabled: false };
    // Only the enabled rows count, or all of them when every one is paused.
    const enabled = scheduled.filter((row) => row.enabled);
    const counted = enabled.length ? enabled : scheduled;
    const before = [
      ...new Set(
        counted.flatMap(
          (row) =>
            briefRoutineTimes(row) ?? [(row.trigger as ScheduleTrigger).localTime.padStart(5, "0")],
        ),
      ),
    ].sort();
    const times = fitBriefTimes(before);
    // Rows of one zone keep it; rows of several fall back to the owner's own.
    const { tzid, tzMode } = counted[0]!.trigger as ScheduleTrigger;
    const oneZone = counted.every((row) => {
      const trigger = row.trigger as ScheduleTrigger;
      return trigger.tzid === tzid && trigger.tzMode === tzMode;
    });
    const same =
      oneZone &&
      counted.every((row) => everyDay((row.trigger as ScheduleTrigger).rrule)) &&
      times.join() === before.join();
    return {
      ...base,
      times,
      ...(same ? {} : { timesChanged: true as const }),
      enabled: enabled.length > 0,
      ...(oneZone
        ? {
            trigger: { type: "schedule" as const, tzid, tzMode, ...dailyRuleForTimes(times) },
            // Rome set a visitor's zone itself, so one that differs is only out of date.
            pinned: tzMode === "fixed" && owner === "guardian",
          }
        : {}),
    };
  }
  async prepare(
    owners: readonly { owner: string; existing: boolean }[],
    guardianDigestTimes: string[] = DEFAULT_TIMES,
  ): Promise<BriefScheduleState> {
    return this.serial(async () => {
      let state = await this.state();
      const raw = (await this.deps.settings.get(BRIEF_SETTINGS_KEY)) as {
        version?: number;
        cutoff?: number;
        owners?: Record<string, { old: OldRoutine[] }>;
        legacyFollowing?: unknown;
        legacySuggestions?: unknown;
      } | null;
      const rows = await this.deps.routines.findAll();
      if (!state) {
        state = {
          version: 2,
          cutoff: raw?.cutoff ?? this.deps.now?.() ?? Date.now(),
          owners: {},
          legacyFollowing:
            raw?.legacyFollowing ?? (await this.deps.settings.get("conciergeFollowing")),
          legacySuggestions:
            raw?.legacySuggestions ?? (await this.deps.settings.get("connectionSuggestions")),
        };
        // Unreleased v1 plans may already exist in a dev profile. Read their ACTUAL pause/time state.
        if (raw?.version === 1) {
          for (const [owner, migration] of Object.entries(raw.owners ?? {})) {
            const live = rows.filter(
              (row) =>
                row.key === `${prefix(owner)}morning` || row.key === `${prefix(owner)}evening`,
            );
            const legacy = rows.filter((row) => migration.old.some((old) => old.id === row.id));
            state.owners[owner] = await this.plan(owner, true, live.length ? live : legacy);
            state.owners[owner]!.old = [...migration.old, ...state.owners[owner]!.old].filter(
              (row, index, all) => all.findIndex((other) => other.id === row.id) === index,
            );
          }
        }
      }
      const grouped = new Map<string, RoutineRow[]>();
      for (const row of rows) {
        if (!isOldDigest(row)) continue;
        const owner = await this.ownerOf(row);
        if (owner) grouped.set(owner, [...(grouped.get(owner) ?? []), row]);
      }
      if (!state.unusedBriefsRemoved)
        state.unusedBriefsRemoved = await this.removeUnusedBriefs(state, rows);
      const known = new Map(owners.map((item) => [item.owner, item.existing]));
      for (const owner of grouped.keys()) if (!known.has(owner)) known.set(owner, true);
      // Earlier builds left an owner on their digest when its times fit no brief. Plan them anew.
      for (const [owner, { phase }] of Object.entries(state.owners)) {
        if ((phase as string) !== "legacy") continue;
        delete state.owners[owner];
        if (owner === "guardian" || grouped.has(owner)) known.set(owner, true);
      }
      for (const [owner, existing] of known) {
        if (state.owners[owner]) continue;
        const plan = await this.plan(owner, existing, grouped.get(owner) ?? []);
        // A surviving routine is evidence of a schedule even if its settings are missing.
        const live = rows.find((row) => row.key === briefRoutineKey(owner));
        if (!plan.old.length && live?.actionName === BRIEF_ACTION) {
          plan.phase = "active";
          plan.enabled = live.enabled ?? true;
          plan.times = briefRoutineTimes(live) ?? plan.times;
          plan.trigger = live.trigger as ScheduleTrigger;
        } else if (
          owner === "guardian" &&
          !plan.old.length &&
          guardianDigestTimes.join() !== DEFAULT_TIMES.join()
        ) {
          // Removing the last follow deletes its digest routines but keeps the chosen times.
          plan.times = fitBriefTimes(guardianDigestTimes);
          plan.enabled = false;
        }
        state.owners[owner] = plan;
      }
      await this.deps.settings.set(BRIEF_SETTINGS_KEY, state);
      return state;
    });
  }
  /**
   * Boot once made a paused routine for every owner with a chat, and a follow
   * made one for its owner. Removes those that turning briefs on would make
   * again as they are: paused, never run, no digest behind them, the
   * default times. Answers whether every one of them is gone.
   */
  private async removeUnusedBriefs(
    state: BriefScheduleState,
    rows: RoutineRow[],
  ): Promise<boolean> {
    let removedAll = true;
    for (const [owner, migration] of Object.entries(state.owners)) {
      if (
        owner === "guardian" ||
        migration.phase !== "active" ||
        migration.old.length ||
        migration.pausedByOwner
      )
        continue;
      const row = rows.find((item) => item.key === briefRoutineKey(owner));
      if (!row || row.actionName !== BRIEF_ACTION || row.enabled) continue;
      if (briefRoutineTimes(row)?.join() !== DEFAULT_TIMES.join()) continue;
      // Deleting a routine deletes its run history, which turning on would not bring back.
      if ((await this.deps.routineRuns.findByRoutineId(row.id, { limit: 1 })).length) continue;
      await this.deps.engine.deactivate(row.id);
      if ((await this.deps.routines.deleteIfNoActiveRuns(row.id)).status === "deleted")
        delete state.owners[owner];
      else removedAll = false;
    }
    return removedAll;
  }
  private async ensure(owner: string): Promise<void> {
    await this.prepare([{ owner, existing: true }]);
    await this.apply();
  }
  private async applyState(state: BriefScheduleState): Promise<void> {
    for (const [owner, migration] of Object.entries(state.owners)) {
      if (migration.phase === "planned") {
        const rule = dailyRuleForTimes(migration.times);
        const key = briefRoutineKey(owner);
        let row = await this.deps.routines.findByKey(key);
        if (row && row.actionName !== BRIEF_ACTION)
          throw new Error("Brief routine key belongs to another action");
        if (!row) {
          const id = await this.deps.routines.create({
            key,
            name: "Daily briefs",
            enabled: false,
            actionName: BRIEF_ACTION,
            args: { owner },
            chatId: null,
            createdBy: { owner },
            trigger: {
              ...(migration.trigger ?? {
                type: "schedule",
                tzid: migration.ownerZone,
                tzMode: owner === "guardian" ? "floating" : "fixed",
              }),
              ...(migration.pinned === false ? { tzid: migration.ownerZone } : {}),
              ...rule,
            },
          });
          const created = await this.deps.routines.findById(id);
          row = created ? toRoutine(created) : null;
        }
        for (const old of migration.old) {
          await this.deps.engine.deactivate(old.id);
          await this.deps.routines.update(old.id, { enabled: false });
        }
        await this.deps.routines.update(row!.id, { enabled: migration.enabled });
        const updated = await this.deps.routines.findById(row!.id);
        if (updated?.enabled) await this.deps.engine.activate(toRoutine(updated));
        migration.phase = "active";
        await this.deps.settings.set(BRIEF_SETTINGS_KEY, state);
      }
      for (const old of migration.old) await this.deps.routines.deleteIfNoActiveRuns(old.id);
    }
  }
  async apply(): Promise<void> {
    return this.serial(async () => {
      const state = await this.state();
      if (!state) throw new Error("Brief migration must be prepared first");
      await this.applyState(state);
      // What is left has no owner Rome can find, or a run that outlived the last boot.
      for (const row of await this.deps.routines.findAll()) {
        if (!isOldDigest(row)) continue;
        await this.deps.engine.deactivate(row.id);
        await this.deps.routines.update(row.id, { enabled: false });
        await this.deps.routines.deleteIfNoActiveRuns(row.id);
      }
    });
  }
  async configure(
    owner: string,
    enabled: boolean | undefined,
    times?: string[],
  ): Promise<{ enabled: boolean; times: string[] }> {
    if (times) {
      dailyRuleForTimes(times);
      if (!canResumeBriefTimes(times))
        throw new Error(
          "A morning occurrence is required; choose at most one morning and one evening time",
        );
    }
    // A pause or time change alone must not create a missing routine.
    if (enabled !== true && !(await this.deps.routines.findByKey(briefRoutineKey(owner)))) {
      if (times)
        throw new Error(
          "Briefs are off for this person. To set their times, turn them on: pass enabled: true with the times.",
        );
      return { enabled: false, times: [] };
    }
    await this.ensure(owner);
    return this.serial(() => this.save(owner, enabled, times));
  }
  /** Call it inside `serial`, after `ensure`. */
  private async save(
    owner: string,
    enabled: boolean | undefined,
    times?: string[],
  ): Promise<{ enabled: boolean; times: string[] }> {
    const state = (await this.state())!;
    const migration = state.owners[owner]!;
    let row = await this.deps.routines.findByKey(briefRoutineKey(owner));
    if (!row) {
      migration.phase = "planned";
      migration.enabled = false;
      await this.deps.settings.set(BRIEF_SETTINGS_KEY, state);
      await this.applyState(state);
      row = await this.deps.routines.findByKey(briefRoutineKey(owner));
    }
    if (!row || row.actionName !== BRIEF_ACTION) throw new Error("No matching brief routine");
    const trigger = row.trigger as ScheduleTrigger;
    const nextEnabled = enabled ?? row.enabled ?? false;
    const savedTimes = dailyClockTimes(trigger.rrule!, trigger.localTime)!;
    // An earlier build could leave a paused brief at times that no brief runs at.
    const nextTimes = times ?? (nextEnabled ? fitBriefTimes(savedTimes) : savedTimes);
    await this.deps.engine.deactivate(row.id);
    await this.deps.routines.update(row.id, {
      enabled: nextEnabled,
      ...(nextTimes.join() === savedTimes.join()
        ? {}
        : { trigger: { ...trigger, ...dailyRuleForTimes(nextTimes) } }),
    });
    const updated = (await this.deps.routines.findById(row.id))!;
    if (updated.enabled) await this.deps.engine.activate(toRoutine(updated));
    migration.times = nextTimes;
    migration.enabled = nextEnabled;
    if (enabled !== undefined) migration.pausedByOwner = !enabled;
    await this.deps.settings.set(BRIEF_SETTINGS_KEY, state);
    return {
      enabled: nextEnabled,
      times: dailyClockTimes(
        (updated.trigger as ScheduleTrigger).rrule!,
        (updated.trigger as ScheduleTrigger).localTime,
      )!,
    };
  }
  /**
   * Turns on the briefs of an owner who has a routine that is off for no
   * reason of theirs that Rome kept: no pause, no digest they had paused, no
   * brief that ever ran. Answers the times they run at, or null when nothing changed.
   */
  async startUnlessPaused(owner: string): Promise<string[] | null> {
    await this.ensure(owner);
    return this.serial(async () => {
      const migration = (await this.state())?.owners[owner];
      const row = await this.deps.routines.findByKey(briefRoutineKey(owner));
      if (!migration || !row || row.enabled || migration.pausedByOwner || migration.old.length)
        return null;
      const runs = await this.deps.routineRuns.findByRoutineId(row.id, { limit: 1 });
      return runs.length ? null : (await this.save(owner, true)).times;
    });
  }
  async rezone(owner: string, zone: string): Promise<void> {
    return this.serial(async () => {
      const state = await this.state();
      const migration = state?.owners[owner];
      if (!state || !migration) return;
      migration.pinned ??=
        migration.trigger?.tzMode === "fixed" &&
        (owner === "guardian" || migration.trigger.tzid !== migration.ownerZone);
      for (const row of await this.deps.routines.findAll()) {
        if (
          row.key !== briefRoutineKey(owner) &&
          !(
            row.key?.startsWith(HELD_BRIEF_KEY_PREFIX) &&
            (row.args as { owner?: string }).owner === owner
          )
        )
          continue;
        const trigger = row.trigger as ScheduleTrigger;
        if (trigger.tzMode !== "fixed" || trigger.tzid !== migration.ownerZone) continue;
        // An explicitly pinned schedule never follows the owner's travelling timezone.
        if (row.key === briefRoutineKey(owner) && migration.pinned) continue;
        const resumeAt = (row.args as { resumeAt?: number }).resumeAt;
        const clock = resumeAt ? wallClock(resumeAt, zone) : null;
        const next = {
          ...trigger,
          tzid: zone,
          ...(clock
            ? {
                date: `${clock.year}-${String(clock.month).padStart(2, "0")}-${String(clock.day).padStart(2, "0")}`,
                localTime: `${String(clock.hour).padStart(2, "0")}:${String(clock.minute).padStart(2, "0")}`,
              }
            : {}),
        };
        await this.deps.engine.deactivate(row.id);
        await this.deps.routines.update(row.id, { trigger: next });
        const updated = await this.deps.routines.findById(row.id);
        if (updated?.enabled) await this.deps.engine.activate(toRoutine(updated));
      }
      migration.ownerZone = zone;
      await this.deps.settings.set(BRIEF_SETTINGS_KEY, state);
    });
  }
}
