// Changing a routine: renaming it and turning it off or back on, as the
// Routines page does through `PATCH /routines/:id`, and changing what it runs
// and when. Agents reach it through `system:change_routine`,
// `system:pause_routine` and `system:resume_routine` (routines/agent-tools.ts),
// so every caller keeps one rule.

import {
  chatNamedByArgs,
  type RoutinesRepository,
  toRoutine,
} from "../db/repositories/routines.js";
import {
  checkRoutineAction,
  checkRoutineName,
  checkRoutineTrigger,
  type CreateRoutineDeps,
  type CreateRoutineInput,
} from "./create.js";
import { retiredEventError, retiredEventService } from "../events/retired-events.js";
import type { RoutineEngine } from "./engine.js";
import { onceHeard } from "./event-source.js";
import { isSyncedRoutineKey } from "./synced-routine-key.js";
import { systemRoutineRefusal } from "./system-routine.js";
import { parseDateAndLocalTime } from "./schedule-trigger-provider.js";
import type { Routine, Trigger } from "./types.js";

/** Why a task chat's routine keeps an action that names its chat. */
export const TASK_CHAT_ROUTINE_ACTION_REFUSAL =
  "A task chat's routine cannot change to an action that names no chat, such as system:summon. To tell the guardian something at a later time, the Concierge sets it, with `defer`, once or with `every` again and again, or a task's schedule for work.";

export type UpdateRoutineResult =
  | { status: "updated"; routine: Routine }
  | { status: "not-found" }
  | { status: "refused"; error: string };

/** What a change stores, each field already checked. */
export interface RoutineChanges {
  name?: string;
  enabled?: boolean;
  trigger?: Trigger;
  actionName?: string;
  /** Null for a call that takes none. */
  account?: string | null;
  args?: Record<string, unknown>;
}

/** Stores a routine's changes and brings its trigger in line. A one-off whose
 * time has passed cannot be turned back on: it would stay on with nothing left
 * to fire. A routine of Rome's own is changed only where its record is. */
export async function updateRoutine(
  deps: {
    routines: Pick<RoutinesRepository, "findById" | "update">;
    engine: Pick<RoutineEngine, "activate" | "deactivate">;
  },
  id: string,
  changes: RoutineChanges,
): Promise<UpdateRoutineResult> {
  const row = await deps.routines.findById(id);
  if (!row) return { status: "not-found" };
  const refusal = systemRoutineRefusal(row.key);
  if (refusal) return { status: "refused", error: refusal };

  if (changes.enabled === true) {
    const error = cannotResume({
      ...toRoutine(row),
      ...(changes.trigger ? { trigger: changes.trigger } : {}),
    });
    if (error) return { status: "refused", error };
  }

  // A new trigger's next fire is set again when it is activated.
  await deps.routines.update(id, changes.trigger ? { ...changes, nextRunAt: null } : changes);
  const updated = await deps.routines.findById(id);
  if (!updated) return { status: "not-found" };
  const routine = toRoutine(updated);
  await deps.engine.deactivate(id);
  if (routine.enabled) await deps.engine.activate(routine);
  return { status: "updated", routine };
}

/** A change someone asks for: a new name, what the routine runs, or when. */
export interface RoutineChangeRequest {
  name?: string;
  actionName?: string;
  account?: string;
  args?: Record<string, unknown>;
  trigger?: CreateRoutineInput["trigger"];
}

/** Changes a routine's name, what it runs or when, each by the rules a new
 * routine meets. A routine of Rome's own is changed only where its record is.
 * A routine an app manages, or one core keeps in line with the Concierge's
 * records, keeps what it runs and when, a routine keeps the chat
 * it works for, and a task chat's routine keeps an action that names a chat. */
export async function changeRoutine(
  deps: Parameters<typeof updateRoutine>[0] &
    Pick<
      CreateRoutineDeps,
      | "actionRegistry"
      | "agentRunner"
      | "resolveOneOffDate"
      | "hasTriggerType"
      | "eventAccountFor"
      | "serviceEvents"
      | "isTaskChat"
    >,
  id: string,
  request: RoutineChangeRequest,
): Promise<UpdateRoutineResult> {
  const row = await deps.routines.findById(id);
  if (!row) return { status: "not-found" };
  const refusal = systemRoutineRefusal(row.key);
  if (refusal) return { status: "refused", error: refusal };
  const routine = toRoutine(row);
  const changesWhat =
    request.actionName !== undefined || request.account !== undefined || request.args !== undefined;
  if ((changesWhat || request.trigger) && routine.managedBy) {
    return {
      status: "refused",
      error: `This routine is managed by the "${routine.managedBy}" app, which decides what it runs and when. Change it from that app.`,
    };
  }
  if ((changesWhat || request.trigger) && isSyncedRoutineKey(routine.key)) {
    return {
      status: "refused",
      error:
        "This routine follows the Concierge's own records, which decide what it runs and when. Change a task's schedule with chat_update, and briefs with brief_configure.",
    };
  }

  const changes: RoutineChanges = {};
  if (request.name !== undefined) {
    const name = checkRoutineName(request.name);
    if (!name.ok) return { status: "refused", error: name.error };
    changes.name = name.value;
  }
  if (changesWhat) {
    const args = request.args ?? routine.args;
    // Another action may be another service's, whose accounts are its own.
    const serviceOf = (actionName: string) => actionName.trim().split(":")[0];
    const sameService =
      request.actionName === undefined ||
      serviceOf(request.actionName) === serviceOf(routine.actionName);
    const account = request.account ?? (sameService ? routine.account : undefined);
    const action = await checkRoutineAction(deps, {
      actionName: request.actionName ?? routine.actionName,
      account,
      args,
    });
    if (!action.ok) return { status: "refused", error: action.error };
    // Who may read what its fires say follows the chat it works for.
    const chat = chatNamedByArgs(action.value.actionName, args);
    if (chat && chat !== row.chatId) {
      return {
        status: "refused",
        error:
          "A routine keeps the chat it works for. Create a new routine to send into another chat.",
      };
    }
    // A task chat's routine cannot move to an action that names no chat, such
    // as `system:summon`, whose run could then send anywhere.
    if (
      !chat &&
      action.value.actionName !== routine.actionName &&
      row.chatId &&
      (await deps.isTaskChat?.(row.chatId))
    ) {
      return { status: "refused", error: TASK_CHAT_ROUTINE_ACTION_REFUSAL };
    }
    changes.actionName = action.value.actionName;
    changes.account = action.value.account ?? null;
    changes.args = action.value.args;
  }
  if (request.trigger) {
    const trigger = await checkRoutineTrigger(deps, request.trigger);
    if (!trigger.ok) return { status: "refused", error: trigger.error };
    changes.trigger = trigger.value;
  }
  const changed = await onceHeard(deps.serviceEvents?.listen, changes.trigger, () =>
    updateRoutine(deps, id, changes),
  );
  return changed.ok ? changed.value : { status: "refused", error: changed.error };
}

/** Why a routine cannot be turned back on, or null when it can. */
function cannotResume(routine: Routine): string | null {
  const { trigger } = routine;
  if (trigger.type === "event-bus") {
    const retired = retiredEventService(trigger.eventName);
    return retired ? retiredEventError(retired) : null;
  }
  if (trigger.type !== "schedule") return null;
  // Writers and migration 0076 date every one-off, so only a malformed row
  // reaches here with neither date nor rrule, and the scheduler refuses it.
  if (!trigger.date && !trigger.rrule?.trim()) {
    return `This one-off at ${trigger.localTime} has no date and can no longer run. Create a new routine to run it.`;
  }
  const state = datedOneOffState(trigger);
  if (state === "past") {
    return `This one-off was set for ${trigger.date} at ${trigger.localTime}, which has passed. Create a new routine to run it again.`;
  }
  if (state === "unparseable") return "schedule.date / localTime is unparseable";
  return null;
}

/** Whether a dated one-off can still fire. A stored tzid Intl rejects makes the
 * parse throw rather than return NaN, so that counts as unparseable too. */
export function datedOneOffState(trigger: {
  date?: string;
  localTime: string;
  tzid: string;
}): "unparseable" | "past" | null {
  if (!trigger.date) return null;
  let fireAt: Date;
  try {
    fireAt = parseDateAndLocalTime(trigger.date, trigger.localTime, trigger.tzid);
  } catch {
    return "unparseable";
  }
  if (Number.isNaN(fireAt.getTime())) return "unparseable";
  return fireAt.getTime() < Date.now() ? "past" : null;
}
