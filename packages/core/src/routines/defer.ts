// Deferred agent self-wakeup. Session model: docs/concepts/sessions.md.
//
// The agent calls `defer` mid-turn with a delay, an absolute time, or an event
// to wait for, plus a note-to-self. We create a one-off routine that, when it
// fires, resumes the *same* session through `system:resume_session` — so the agent
// wakes in its own conversation with full context. A time wakeup is a dated
// schedule routine; an event wakeup is a `once` event-bus routine. A
// repeating one (the Concierge's alone) is a daily or weekly schedule routine
// that wakes the chat at each run until it is deleted.
//
// This module shapes the `system:create_routine` args from the parsed wake-up. The side
// effects (reading the live thread context, subscribing to an app's event,
// calling create_routine through the action engine) are injected by the
// caller (`agent-session.ts`) so this stays testable without a running engine.

import type { WakeUp } from "../agent/index.js";
import type { ThreadContext } from "../core/types.js";
import type { EventSource } from "./event-source.js";
import type { EventFilterCondition, Trigger } from "./types.js";

/** The action the one-off routine fires: `system:resume_session` continues this
 * thread's conversation on any channel. It's a thin shim over the
 * main-process backend-turn orchestrator — defer needs only name the session to
 * resume; the orchestrator owns running the turn and delivering the reply. */
export const RESUME_SESSION_ACTION = "system:resume_session";

/** Whether a routine is an agent's `defer` wait for an event. */
export function isDeferWait(routine: { trigger: unknown; actionName: string }): boolean {
  const trigger = routine.trigger as Trigger;
  return (
    trigger.type === "event-bus" &&
    trigger.once === true &&
    routine.actionName === RESUME_SESSION_ACTION
  );
}

/** The thread the `defer` call is running in, captured from the live session. */
export interface DeferContext {
  agentName?: string;
  /** Exact runtime session to resume when the one-off routine fires. */
  sessionId: string;
  channelContext?: ThreadContext;
  /** Whose the thread's chat is, so the wake-up reaches that person even
   *  after the chat is gone. */
  ownerKey?: string;
  /** The turn that called `defer`, so the woken turn can find its context. */
  turnId?: string;
  /** When `defer` was called. */
  scheduledAt: Date;
}

export interface DeferDeps {
  context: DeferContext;
  /** Persist + activate the one-off routine; returns create_routine's `data`
   * (or throws on a domain error). Injected so this module never touches the
   * action engine directly. */
  createRoutine: (args: Record<string, unknown>) => Promise<unknown>;
  /** The zone a repeating wake-up of owner `ownerKey`'s chat fires in when it
   *  names none, and whether it follows the owner when their zone changes.
   *  Absent, UTC, fixed. */
  zoneOf?: (ownerKey: string | undefined) => Promise<{ tzid: string; floating: boolean }>;
  /** What to wait for, when the wait names its event by `eventName`. The source
   * of an event of Rome's own services, which the routine then listens to; for any
   * other, whether whoever declares it could subscribe, or a warning when no one
   * declares a service's event. Called before the routine is created; on `ok: false`
   * no routine is created. Absent = no check. */
  prepareEventWait?: (
    eventName: string,
    filter: { field: string; equals: string }[],
    account?: string,
  ) => Promise<
    | {
        ok: true;
        source?: Omit<EventSource, "account">;
        /** With `source`: the conditions it does not hold to by itself. */
        filter?: EventFilterCondition[];
        subscription?: "existing" | "created";
        warning?: string;
      }
    | { ok: false; error: string }
  >;
}

export type DeferResult =
  | {
      ok: true;
      name: string;
      /** When it wakes, again and again, in words, such as "every day at 11:00". */
      repeats: string;
      routineId?: string;
    }
  | {
      ok: true;
      /** The name stored on the one-off routine (shown on the Routines page). */
      name: string;
      /** Absolute UTC instant the wakeup is scheduled for (ISO 8601). */
      deferredUntil: string;
      routineId?: string;
    }
  | {
      ok: true;
      name: string;
      /** The event type the wakeup waits for. */
      waitingFor: string;
      /** When the wait ends without the event (ISO 8601), when it has a deadline. */
      deadline?: string;
      /** For an event an app declares: whether the provider subscription was
       * already there or was created for this wait. */
      subscription?: "existing" | "created";
      /** Set when the wait was created but may never fire, as no one declares
       * the event. */
      warning?: string;
      routineId?: string;
    };

/** Build the args `system:resume_session` fires with: which runtime session to continue,
 * where its reply is delivered, and the prompt the woken turn receives.
 * No trust fields — a continuation skips the inbound trust pipeline. */
function buildResumeArgs(
  context: DeferContext,
  prompt: Record<string, unknown>,
  wakeUp: WakeUp,
): Record<string, unknown> {
  const channelContext = context.channelContext;
  return {
    sessionId: context.sessionId,
    // The task chat the check is for: the task's "later" time is read from
    // here, and stopping the task cancels it.
    ...(wakeUp.kind !== "repeat" && wakeUp.chatId ? { chatId: wakeUp.chatId } : {}),
    channel: channelContext?.channel,
    threadId: channelContext?.threadId,
    channelUserId: channelContext?.channelUserId,
    agentName: context.agentName ?? "main",
    ...(context.ownerKey ? { ownerKey: context.ownerKey } : {}),
    ...prompt,
  };
}

/**
 * The prompt the woken turn receives: what fired, then the agent's
 * note-to-self and where it was written, since the session that wakes may be
 * a newer one with none of that turn in its context.
 */
function wakePrompt(headline: string, wakeUp: WakeUp, context: DeferContext): string {
  const chatId = wakeUp.kind === "repeat" ? undefined : wakeUp.chatId;
  const attrs = [
    `scheduled_at="${context.scheduledAt.toISOString()}"`,
    ...(context.turnId ? [`turn_id="${xmlAttr(context.turnId)}"`] : []),
    ...(chatId ? [`chat_id="${xmlAttr(chatId)}"`] : []),
    // It wakes again on its own: no `defer` again for the next one.
    ...(wakeUp.kind === "repeat" ? [`repeats="${xmlAttr(repeatsOf(wakeUp))}"`] : []),
  ].join(" ");
  return `${headline}\n<defer_note ${attrs}>\n${wakeUp.note}\n</defer_note>`;
}

/** The iCal weekday code of each weekday. */
const RRULE_DAY: Record<string, string> = {
  mon: "MO",
  tue: "TU",
  wed: "WE",
  thu: "TH",
  fri: "FR",
  sat: "SA",
  sun: "SU",
};

/** When a repeating wake-up fires, in words, such as "every mon, fri at 09:00". */
function repeatsOf(wakeUp: Extract<WakeUp, { kind: "repeat" }>): string {
  const when = wakeUp.days ? `every ${wakeUp.days.join(", ")}` : "every day";
  return `${when} at ${wakeUp.at}${wakeUp.tzid ? ` ${wakeUp.tzid}` : ""}`;
}

/**
 * The check's name as its headline shows it, on one line, so no line of a
 * name can pass for the `<defer_note>` header under it.
 */
function headlineName(name: string): string {
  return name.replace(/\s+/g, " ").trim();
}

function xmlAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

/** Schedule the deferred wakeup. Throws (for the tool to relay as an error)
 * on a missing thread context. */
export async function runDefer(parsed: WakeUp, deps: DeferDeps): Promise<DeferResult> {
  const channelContext = deps.context.channelContext;
  if (!channelContext?.channel || !channelContext?.threadId) {
    throw new Error("defer is only available inside an active conversation thread");
  }

  if (parsed.kind === "event") {
    const { eventName, service, event, args, account, sourcePattern } = parsed.event;
    // First: a routine on an event nothing delivers would wait forever.
    const prepared =
      deps.prepareEventWait && eventName !== undefined
        ? await deps.prepareEventWait(eventName, parsed.event.filter ?? [], account)
        : { ok: true as const };
    if (!prepared.ok) throw new Error(prepared.error);
    const filter = prepared.filter ?? parsed.event.filter;
    const data = await deps.createRoutine({
      name: parsed.name,
      trigger: {
        type: "event-bus" as const,
        ...(prepared.source ??
          (eventName === undefined
            ? { service, event, ...(args ? { args } : {}) }
            : { eventName })),
        ...(account ? { account } : {}),
        ...(sourcePattern ? { sourcePattern } : {}),
        ...(filter?.length ? { filter } : {}),
        once: true,
      },
      actionName: RESUME_SESSION_ACTION,
      // `system:resume_session` appends a summary of the event payload to `text`.
      args: buildResumeArgs(
        deps.context,
        {
          text: wakePrompt(`📨 Event arrived: ${headlineName(parsed.name)}`, parsed, deps.context),
          attachEvent: true,
          // What the chat shows while it waits, and when the wait ends without
          // the event: the trigger wakes the session then with a payload that
          // says so (event-bus-trigger-provider.ts). Only an agent whose
          // policy asks for them gives them.
          ...(parsed.waitingFor ? { waitingFor: parsed.waitingFor } : {}),
          ...(parsed.deadlineMs !== undefined
            ? { deadline: new Date(parsed.deadlineMs).toISOString() }
            : {}),
        },
        parsed,
      ),
    });
    const routineId = (data as { routineId?: string } | null | undefined)?.routineId;
    return {
      ok: true,
      name: parsed.name,
      waitingFor: eventName ?? `${service}.${event}`,
      ...(parsed.deadlineMs !== undefined
        ? { deadline: new Date(parsed.deadlineMs).toISOString() }
        : {}),
      ...(prepared.subscription ? { subscription: prepared.subscription } : {}),
      ...(prepared.warning ? { warning: prepared.warning } : {}),
      ...(routineId ? { routineId } : {}),
    };
  }

  if (parsed.kind === "repeat") {
    // A zone it names stays put; else it fires in the owner's zone.
    const zone = parsed.tzid
      ? { tzid: parsed.tzid, floating: false }
      : ((await deps.zoneOf?.(deps.context.ownerKey)) ?? { tzid: "UTC", floating: false });
    const { tzid, floating } = zone;
    const data = await deps.createRoutine({
      name: parsed.name,
      trigger: {
        type: "schedule" as const,
        tzid,
        tzMode: floating ? ("floating" as const) : ("fixed" as const),
        localTime: parsed.at,
        rrule: parsed.days
          ? `FREQ=WEEKLY;BYDAY=${parsed.days.map((day) => RRULE_DAY[day]).join(",")}`
          : "FREQ=DAILY",
      },
      actionName: RESUME_SESSION_ACTION,
      args: buildResumeArgs(
        deps.context,
        { text: wakePrompt(`⏰ Time's up: ${headlineName(parsed.name)}`, parsed, deps.context) },
        parsed,
      ),
    });
    const routineId = (data as { routineId?: string } | null | undefined)?.routineId;
    return {
      ok: true,
      name: parsed.name,
      repeats: `${repeatsOf(parsed)}${parsed.tzid ? "" : ` ${tzid}`}`,
      ...(routineId ? { routineId } : {}),
    };
  }

  const fireAt = new Date(parsed.fireAtMs);
  const iso = fireAt.toISOString();

  const createArgs = {
    // Routine name, shown on the Routines page.
    name: parsed.name,
    // A one-off pinned to an absolute UTC instant. Expressing the instant in UTC
    // sidesteps any guardian-timezone resolution — an instant is the same
    // instant in every zone — and `fixed` keeps it from drifting.
    trigger: {
      type: "schedule" as const,
      tzid: "UTC",
      tzMode: "fixed" as const,
      date: iso.slice(0, 10),
      localTime: iso.slice(11, 16),
    },
    actionName: RESUME_SESSION_ACTION,
    // The ⏰ prefix marks it in the thread, and the note says what to do.
    args: buildResumeArgs(
      deps.context,
      { text: wakePrompt(`⏰ Time's up: ${headlineName(parsed.name)}`, parsed, deps.context) },
      parsed,
    ),
  };

  const data = await deps.createRoutine(createArgs);
  const routineId = (data as { routineId?: string } | null | undefined)?.routineId;

  return { ok: true, name: parsed.name, deferredUntil: iso, ...(routineId ? { routineId } : {}) };
}
