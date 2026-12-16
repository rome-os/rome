import type { SettingsRepository } from "../db/repositories/settings.js";
import { type RoutinesRepository, toRoutine } from "../db/repositories/routines.js";
import type { ScheduleTrigger } from "../routines/types.js";
import type { RoutineEngine } from "../routines/engine.js";
import { sessionOwnerKey, type SessionActor } from "../access/session-actor.js";
import { mainChatIdOf } from "./main-chat.js";
import { planBriefMigration, type BriefMigrationPlan, type BriefSlot } from "./brief.js";

export const BRIEF_SETTINGS_KEY = "conciergeBriefs";
export const BRIEF_ACTION = "core:concierge_brief";
export const briefRoutineKey = (owner: string, slot: BriefSlot): string =>
  `concierge-brief:${owner === "guardian" ? "" : `${mainChatIdOf(owner)}:`}${slot}`;

type RoutineRow = NonNullable<Awaited<ReturnType<RoutinesRepository["findById"]>>>;
interface OwnerMigration {
  phase: "planned" | "active" | "legacy";
  plan: BriefMigrationPlan;
  old: { id: string; key: string; enabled: boolean; trigger: unknown }[];
}
export interface BriefScheduleState {
  version: 1;
  cutoff: number;
  owners: Record<string, OwnerMigration>;
  mailLifecycleSeeded?: boolean;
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
  ownerOfChat(chatId: string): Promise<string | null>;
  timezone(owner: string): Promise<string>;
  now?: () => number;
}

/** The durable migration plan is saved before Following may synchronize old digests. */
export class ConciergeBriefSchedules {
  constructor(private deps: BriefScheduleDeps) {}

  async state(): Promise<BriefScheduleState | null> {
    const value = (await this.deps.settings.get(BRIEF_SETTINGS_KEY)) as BriefScheduleState | null;
    return value?.version === 1 ? value : null;
  }

  private async ownerOf(row: RoutineRow): Promise<string | null> {
    if (row.createdBy) return sessionOwnerKey(row.createdBy as SessionActor);
    if (row.chatId) return this.deps.ownerOfChat(row.chatId);
    return /^concierge-digest:\d{2}:\d{2}$/.test(row.key ?? "") ? "guardian" : null;
  }

  async prepare(
    owners: readonly { owner: string; existing: boolean }[],
  ): Promise<BriefScheduleState> {
    const saved = await this.state();
    if (saved) return saved;
    const grouped = new Map<string, RoutineRow[]>();
    for (const row of await this.deps.routines.findAll()) {
      if (!row.key?.startsWith("concierge-digest:")) continue;
      const owner = await this.ownerOf(row);
      if (owner) grouped.set(owner, [...(grouped.get(owner) ?? []), row]);
    }
    const known = new Map(owners.map((item) => [item.owner, item.existing]));
    for (const owner of grouped.keys()) if (!known.has(owner)) known.set(owner, true);
    const state: BriefScheduleState = {
      version: 1,
      cutoff: this.deps.now?.() ?? Date.now(),
      owners: {},
      legacyFollowing: await this.deps.settings.get("conciergeFollowing"),
      legacySuggestions: await this.deps.settings.get("connectionSuggestions"),
    };
    for (const [owner, existing] of known) {
      const rows = grouped.get(owner) ?? [];
      const unsupported = rows.some((row) => {
        const trigger = row.trigger as {
          type?: string;
          localTime?: string;
          rrule?: string;
          date?: string;
        };
        return (
          trigger.type !== "schedule" ||
          !trigger.localTime ||
          trigger.date !== undefined ||
          trigger.rrule !== "FREQ=DAILY"
        );
      });
      const plan = unsupported
        ? { status: "keep_legacy" as const }
        : planBriefMigration(
            existing,
            rows.map((row) => ({
              time: (row.trigger as { localTime: string }).localTime,
              enabled: row.enabled ?? true,
            })),
          );
      state.owners[owner] = {
        phase: plan.status === "ready" ? "planned" : "legacy",
        plan,
        old: rows.map((row) => ({
          id: row.id,
          key: row.key as string,
          enabled: row.enabled ?? true,
          trigger: row.trigger,
        })),
      };
    }
    await this.deps.settings.set(BRIEF_SETTINGS_KEY, state);
    return state;
  }

  async apply(): Promise<void> {
    const state = await this.state();
    if (!state) throw new Error("Brief migration must be prepared first");
    for (const [owner, migration] of Object.entries(state.owners)) {
      if (migration.phase === "active") {
        for (const old of migration.old) await this.deps.routines.deleteIfNoActiveRuns(old.id);
        continue;
      }
      if (migration.phase !== "planned" || migration.plan.status !== "ready") continue;
      const plan = migration.plan;
      const zone = await this.deps.timezone(owner);
      const ids = new Map<BriefSlot, string>();
      for (const slot of ["morning", "evening"] as const) {
        const key = briefRoutineKey(owner, slot);
        const existing = await this.deps.routines.findByKey(key);
        if (existing && existing.actionName !== BRIEF_ACTION)
          throw new Error("Brief routine key belongs to another action");
        const previousTrigger = migration.old
          .map((old) => old.trigger as ScheduleTrigger)
          .find((trigger) => trigger.localTime === plan[slot].time);
        const id =
          existing?.id ??
          (await this.deps.routines.create({
            key,
            name: slot === "morning" ? "Morning brief" : "Evening brief",
            enabled: false,
            actionName: BRIEF_ACTION,
            args: { owner, slot },
            chatId: null,
            createdBy: { owner },
            trigger: previousTrigger ?? {
              type: "schedule",
              localTime: plan[slot].time,
              rrule: "FREQ=DAILY",
              tzid: zone,
              tzMode: owner === "guardian" ? "floating" : "fixed",
            },
          }));
        ids.set(slot, id);
      }
      for (const old of migration.old) {
        await this.deps.engine.deactivate(old.id);
        await this.deps.routines.update(old.id, { enabled: false });
      }
      for (const slot of ["morning", "evening"] as const) {
        const id = ids.get(slot) as string;
        await this.deps.routines.update(id, { enabled: plan[slot].enabled });
        const row = await this.deps.routines.findById(id);
        if (row?.enabled) await this.deps.engine.activate(toRoutine(row));
      }
      migration.phase = "active";
      await this.deps.settings.set(BRIEF_SETTINGS_KEY, state);
      for (const old of migration.old) await this.deps.routines.deleteIfNoActiveRuns(old.id);
    }
  }

  async configure(
    owner: string,
    slot: BriefSlot | "all",
    enabled: boolean | undefined,
    time?: string,
  ): Promise<{ slot: BriefSlot; enabled: boolean; time: string }[]> {
    if (time && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))
      throw new Error("Brief time must be HH:mm");
    if (time && slot === "all") throw new Error("Change each brief's time separately");
    let state = await this.state();
    if (state && !state.owners[owner]) {
      state.owners[owner] = {
        phase: "planned",
        plan: {
          status: "ready",
          morning: { time: "09:00", enabled: false },
          evening: { time: "18:00", enabled: false },
        },
        old: [],
      };
      await this.deps.settings.set(BRIEF_SETTINGS_KEY, state);
      await this.apply();
      state = await this.state();
    }
    if (state?.owners[owner]?.phase === "legacy" && enabled === false && slot === "all" && !time) {
      const changed = [];
      for (const old of state.owners[owner]!.old) {
        await this.deps.engine.deactivate(old.id);
        await this.deps.routines.update(old.id, { enabled: false });
        old.enabled = false;
        const localTime = (old.trigger as { localTime: string }).localTime;
        changed.push({
          slot: localTime < "12:00" ? ("morning" as const) : ("evening" as const),
          enabled: false,
          time: localTime,
        });
      }
      await this.deps.settings.set(BRIEF_SETTINGS_KEY, state);
      return changed;
    }
    if (!state || state.owners[owner]?.phase !== "active")
      throw new Error("This owner's legacy schedule needs an explicit migration choice");
    const changed = [];
    for (const selected of slot === "all" ? (["morning", "evening"] as const) : [slot]) {
      const row = await this.deps.routines.findByKey(briefRoutineKey(owner, selected));
      if (!row || row.actionName !== BRIEF_ACTION) throw new Error("No matching brief routine");
      const trigger = row.trigger as {
        type: "schedule";
        localTime: string;
        rrule: string;
        tzid: string;
        tzMode: "floating" | "fixed";
      };
      const nextEnabled = enabled ?? row.enabled ?? false;
      await this.deps.engine.deactivate(row.id);
      await this.deps.routines.update(row.id, {
        enabled: nextEnabled,
        ...(time ? { trigger: { ...trigger, localTime: time } } : {}),
      });
      const updated = await this.deps.routines.findById(row.id);
      if (updated?.enabled) await this.deps.engine.activate(toRoutine(updated));
      changed.push({ slot: selected, enabled: nextEnabled, time: time ?? trigger.localTime });
    }
    return changed;
  }
}

/** Old digest synchronization leaves migrated owners' snapshot keys untouched. */
export function managedBriefOwners(state: unknown): {
  installed: boolean;
  owners: Set<string>;
  legacyOwners: Set<string>;
  oldKeys: Set<string>;
} {
  const parsed = state as BriefScheduleState | null;
  const owners = new Set<string>();
  const oldKeys = new Set<string>();
  const legacyOwners = new Set<string>();
  if (parsed?.version === 1)
    for (const [owner, migration] of Object.entries(parsed.owners)) {
      if (migration.phase === "legacy") legacyOwners.add(owner);
      else owners.add(owner);
      for (const old of migration.old) oldKeys.add(old.key);
    }
  return { installed: parsed?.version === 1, owners, legacyOwners, oldKeys };
}
