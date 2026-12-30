// Creating a routine: the one set of rules for a routine made on the Routines
// page or a chat's card (`POST /routines`), by an agent or by an app
// (`system:create_routine`, which reaches this through the `routines.create`
// worker call). Each caller adds only what it alone knows: a person's request
// names the chat it was made in, an app's routine is managed by that app.

import type { SessionActor } from "../access/session-actor.js";
import { z } from "zod";
import { actionExecutionContext } from "../apps/actions/context.js";
import { COMMUNITY_ROUTINE_REFUSAL, type RoutinesRepository } from "../db/repositories/routines.js";
import { olderDeviceCall } from "./older-device-calls.js";
import { TASK_CHAT_SEND_REFUSAL, webchatMessageTarget } from "./task-chat-sends.js";
import { retiredEventError, retiredEventService } from "../events/retired-events.js";
import { createLogger } from "../logger.js";
import type { RoutineEngine } from "./engine.js";
import { onceHeard, type ServiceEvents } from "./event-source.js";
import { parseDateAndLocalTime } from "./schedule-trigger-provider.js";
import { systemRoutineOf } from "./system-routine.js";
import type { EventBusTrigger, Routine, Trigger } from "./types.js";

const log = createLogger("create-routine");

export type CreateRoutineResult =
  | { status: "ok"; data: { routineId: string } }
  | {
      status: "error";
      error: string;
      existingId?: string;
      /** The accounts to choose from, when the trigger must name one. */
      eventAccounts?: readonly string[];
      /** The accounts to choose from, when the action must run on a named one. */
      actionAccounts?: readonly string[];
    };

/** Who asks for the routine. Absent, it is read from the running action: the
 * app that called it, or the agent whose turn it is. A person's request names
 * the chat it was made in, if any. */
export type RoutineCreator =
  | { kind: "person"; madeIn?: string }
  | {
      kind: "action";
      callerAppId?: string;
      agentName?: string;
      /** The person the action acts for (null for no one) and the dashboard
       * chat it runs in, when it runs in an app's worker: main reads no action
       * of its own then. Absent, the running action's context says. */
      origin?: { actor: SessionActor | null; chatId?: string };
    };

// The engine merges trigger payloads into action args under this key. Forbid
// it in caller-supplied args so a routine never silently overwrites it.
const RESERVED_ARG_KEY = "__triggerPayload";

const scheduleTriggerSchema = z.object({
  type: z.literal("schedule"),
  tzid: z.string().describe("IANA timezone identifier, e.g. America/Los_Angeles"),
  tzMode: z
    .enum(["fixed", "floating"])
    .describe(
      "REQUIRED — how the timezone is bound; choose deliberately. 'floating' means the routine follows the guardian: it fires at localTime in their CURRENT timezone and re-targets automatically if they move (use this for almost everything — 'remind me at 9am' means 9am wherever they are). 'fixed' pins the absolute zone in tzid forever, ignoring where the guardian goes — only for a zone-anchored event (a travel reminder at the destination's time, a market open, a locale-tied broadcast). A one-off is always stored as 'fixed': a dated one fires in tzid, and one with neither date nor rrule fires at the next localTime in tzid, or in the guardian's current zone when 'floating'.",
    ),
  localTime: z.string().describe("Time of day in HH:mm format (24-hour)"),
  rrule: z
    .string()
    .optional()
    .describe("iCal RRULE for a recurring routine; mutually exclusive with date"),
  date: z
    .string()
    .optional()
    .describe(
      "Calendar date (YYYY-MM-DD) for a one-off; omit both date and rrule to fire once at the next localTime, stored as that date",
    ),
});

const eventBusTriggerSchema = z.object({
  type: z.literal("event-bus"),
  service: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "The service of a result of system:search_event_catalog. With event and args it says which event fires the routine, and where; Rome then has the service send it for as long as the routine is on",
    ),
  event: z.string().trim().min(1).optional().describe("The name of that result"),
  args: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'What that result\'s inputSchema asks for, such as { "repo": "acme/web" }. Omit when it asks for nothing',
    ),
  eventName: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Instead of service, event and args, for an event that is not in that catalog: the eventName that connector:connector_event_subscribe returned, or an app's own event",
    ),
  account: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "Only for an event of a connected account, such as new mail: the account whose events fire it. May be left out while the service has one account",
    ),
  sourcePattern: z.string().optional(),
  filter: z
    .array(z.object({ field: z.string().min(1), equals: z.string() }))
    .optional()
    .describe("Payload conditions, AND-ed together; omit to fire on every matching event"),
  once: z
    .boolean()
    .optional()
    .describe("Fire on the first matching event only, then disable the routine"),
});

const manualTriggerSchema = z.object({
  type: z.literal("manual"),
  // No config: a manual routine never fires on its own. Use this for a saved
  // playbook the guardian runs on demand from the dashboard's Run-now button.
});

export const createRoutineInputSchema = z.object({
  name: z.string().min(1).describe("Human-readable routine name shown to the guardian"),
  key: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional stable, unique identity for dedup/idempotency, distinct from the display name. " +
        "Creation is rejected if a routine already uses this key. Omit unless you need to " +
        "recreate or guard against double-creating a specific routine (e.g. an app managing its own).",
    ),
  trigger: z
    .discriminatedUnion("type", [scheduleTriggerSchema, eventBusTriggerSchema, manualTriggerSchema])
    .describe("When the routine fires"),
  actionName: z.string().min(1).describe("Name of the action to run when the trigger fires"),
  account: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Only when the action is a connected service's tool: the account to run it on, as the action's description lists it. May be left out while the service has one account. For a device's tool: the device's id, always",
    ),
  args: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "A single argument object passed to the action. Not an array — to fan out, create one routine per argument set",
    ),
  enabled: z
    .boolean()
    .optional()
    .describe("Whether the routine is live on creation (default true)"),
});

export type CreateRoutineInput = z.infer<typeof createRoutineInputSchema>;

export interface CreateRoutineDeps {
  routinesRepo: RoutinesRepository;
  /** Real engine in the main process, RPC-backed proxy in the action worker —
   * injected per process, so this action never knows where it runs. */
  routineEngine: RoutineEngine;
  /** The action registry of the executing process. Used to reject a routine
   * bound to an action that doesn't exist, or with args its input schema
   * rejects — otherwise the routine persists and fails on every fire. Both the
   * main process and the action worker put a fully-populated registry in the
   * action deps. */
  actionRegistry: ActionExistenceChecker;
  /** Core's resolver that stores "once at the next localTime" as a dated
   * one-off, the same one POST /routines uses. Each process binds it to its own
   * guardian-timezone setting. */
  resolveOneOffDate: (trigger: Trigger) => Promise<Trigger>;
  /** Answers whether an agent may call an action, with the same resolution as
   * the agent tool gate. Without it, agents cannot schedule explicit actions. */
  agentRunner?: { hasAction?(agentName: string, actionName: string): boolean | Promise<boolean> };
  /** The account an event trigger means, spelled as its events name it, or why it means
   * none (connections/connection-layer/event-account.ts). Absent, any name is kept. */
  eventAccountFor?: (
    eventName: string,
    account?: string,
  ) => { account?: string; error?: string; accounts?: readonly string[] };
  /** The events that services send. Absent, a trigger waits for an event by its name alone. */
  serviceEvents?: ServiceEvents;
  /** Whether this server fires triggers of a type. Absent, every type the
   * schema allows is taken. */
  hasTriggerType?: (type: string) => boolean;
  /** Whether a dashboard chat is a task chat, whose messages only its own
   * turns write. Absent, no routine is refused for sending into one. */
  isTaskChat?: (chatId: string) => Promise<boolean>;
}

/** What create_routine asks the action registry about a target action: whether
 * it is registered, whether it is explicit, and whether args fit its input
 * schema. Named (rather than an inline shape) so the dependency reads as a
 * contract; the runtime passes the full registry, which satisfies it. */
type Awaitable<T> = T | Promise<T>;

export interface ActionExistenceChecker {
  has(name: string): boolean | Promise<boolean>;
  /** True when the action is `visibility: explicit`. */
  isExplicit(name: string): boolean | Promise<boolean>;
  /** An error message when `args` fail the action's input schema, else null. */
  validateArgs(
    name: string,
    args: Record<string, unknown>,
    account?: string,
  ): string | null | Promise<string | null>;
  /** The account a call of the action means, or why it reaches none. */
  accountFor?(
    name: string,
    account?: string,
  ): Awaitable<{ account?: string; error?: string; accounts?: readonly string[] }>;
  /** The action's full ID, for a routine saved under the name it was asked by. */
  getCanonicalName?(name: string): string | undefined | Promise<string | undefined>;
}

/** Error returned when a routine names an action that isn't registered. Names
 * the remedy so the agent routes correctly instead of guessing again: build the
 * missing automation as a workflow (which registers a `<appId>_run` action),
 * or fall back to the always-available `system:summon` / `system:send_message`. */
export function unknownActionError(actionName: string): string {
  return (
    `actionName "${actionName}" is not a registered action. ` +
    `To run multi-step work that doesn't exist yet, build it first with the ` +
    `workflow_creation skill (it registers a "<appId>_run" action), then bind the ` +
    `routine to that action. For one-shot judgement or a notification, use the ` +
    `built-in "system:summon" or "system:send_message".`
  );
}

const LOCAL_TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// The FREQ and BYDAY tokens ScheduleTriggerProvider.rruleToCron understands.
// It silently falls back (unknown FREQ → DAILY, unknown BYDAY → Sunday), so a
// typo would otherwise produce a live routine on the wrong cadence. Reject
// anything outside these sets up front.
const VALID_FREQ = new Set(["MINUTELY", "HOURLY", "DAILY", "WEEKLY", "MONTHLY", "YEARLY"]);
const VALID_BYDAY = new Set(["SU", "MO", "TU", "WE", "TH", "FR", "SA"]);

// The clauses ScheduleTriggerProvider.rruleToCron actually applies for each
// FREQ. Anything else in the RRULE (e.g. INTERVAL under WEEKLY, BYDAY under
// DAILY, or COUNT/UNTIL anywhere) is silently ignored by the cron conversion,
// changing the cadence the caller asked for — so reject it. Keep in sync with
// rruleToCron; the deeper fix is for that converter to fail loudly itself.
const HONORED_CLAUSES: Record<string, Set<string>> = {
  MINUTELY: new Set(["FREQ", "INTERVAL"]),
  HOURLY: new Set(["FREQ", "INTERVAL"]),
  DAILY: new Set(["FREQ", "INTERVAL"]),
  WEEKLY: new Set(["FREQ", "BYDAY"]),
  MONTHLY: new Set(["FREQ", "INTERVAL", "BYMONTHDAY"]),
  YEARLY: new Set(["FREQ", "BYMONTH", "BYMONTHDAY"]),
};

/** Trim the exact-match string fields of an event-bus trigger so a value with
 * stray whitespace (`" gmail.x "`) isn't persisted verbatim and then never
 * matched by EventBusTriggerProvider's exact comparison. `equals` is left
 * untouched — it's matched against payload values that may legitimately contain
 * whitespace. Schedule triggers pass through unchanged. */
function canonicalizeTrigger(
  trigger: Exclude<CreateRoutineInput["trigger"], { type: "event-bus" }> | EventBusTrigger,
): Trigger {
  if (trigger.type === "schedule") {
    // A dated one-off is an absolute instant: pin it to a `fixed` zone at
    // creation. `floating` would make the scheduler resolve the fire
    // instant against the guardian's *live* zone, which (a) disagrees with the
    // past-date check below — computed from the stored `tzid` — and (b) would
    // silently move the instant if the guardian's zone later changes, even
    // though a one-off should fire at the moment it was scheduled for. The
    // supplied `tzid` is the zone at creation, so pinning it resolves the
    // one-off to a stable absolute instant.
    if (trigger.date && trigger.tzMode !== "fixed") {
      return { ...trigger, tzMode: "fixed" };
    }
    return trigger;
  }
  // Event-bus triggers need their match strings trimmed.
  if (trigger.type !== "event-bus") return trigger;
  return {
    ...trigger,
    eventName: trigger.eventName.trim(),
    ...(trigger.sourcePattern !== undefined ? { sourcePattern: trigger.sourcePattern.trim() } : {}),
    ...(trigger.filter
      ? { filter: trigger.filter.map((c) => ({ field: c.field.trim(), equals: c.equals })) }
      : {}),
  };
}

/** Why a trigger cannot start a new routine, or null when it can. A routine's
 * draft card checks it before it shows the draft, so "Turn it on" cannot fail on
 * a rule the agent could still have fixed. */
export function newTriggerError(trigger: Trigger): string | null {
  return validateTrigger(canonicalizeTrigger(trigger));
}

/** Validate trigger fields per type. Returns an error string (for the agent to
 * relay) or null. Fails closed so a malformed trigger never becomes an enabled
 * routine that silently never fires. */
function validateTrigger(trigger: Trigger): string | null {
  if (trigger.type === "schedule") {
    if (!LOCAL_TIME_RE.test(trigger.localTime)) {
      return `trigger.localTime "${trigger.localTime}" must be HH:mm (24-hour), e.g. 09:30`;
    }
    if (trigger.tzid !== "UTC") {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: trigger.tzid });
      } catch {
        return `trigger.tzid "${trigger.tzid}" is not a valid IANA timezone`;
      }
    }
    if (trigger.date !== undefined) {
      if (!DATE_RE.test(trigger.date)) {
        return 'trigger.date must be "YYYY-MM-DD"';
      }
      // Shape alone isn't enough: "2026-02-30" matches the regex but the
      // scheduler's Date.UTC conversion silently normalizes it to Mar 2, so the
      // routine fires on a different day than asked. Reject dates that don't
      // round-trip through a real calendar.
      const [y, mo, d] = trigger.date.split("-").map(Number);
      const parsed = new Date(Date.UTC(y, mo - 1, d));
      if (
        parsed.getUTCFullYear() !== y ||
        parsed.getUTCMonth() !== mo - 1 ||
        parsed.getUTCDate() !== d
      ) {
        return `trigger.date "${trigger.date}" is not a real calendar date`;
      }
      if (trigger.rrule) {
        return "trigger.date and trigger.rrule are mutually exclusive";
      }
      // A one-off whose instant has already passed would persist as an enabled
      // routine that never fires (ScheduleTriggerProvider assumes the create
      // path filtered these out). Compare in the routine's own timezone so a
      // positive-offset zone can't slip an already-expired one-off through.
      const fireAt = parseDateAndLocalTime(trigger.date, trigger.localTime, trigger.tzid);
      if (fireAt.getTime() < Date.now()) {
        return `trigger.date "${trigger.date}" ${trigger.localTime} is in the past for ${trigger.tzid}`;
      }
    }
    // A blank rrule ("") is neither a real recurrence nor an omitted one: with
    // no date it reads as "fire once at the next localTime", silently changing
    // recurring intent into a one-off. Reject it; omit rrule entirely for a
    // one-off.
    if (trigger.rrule !== undefined && !trigger.rrule.trim()) {
      return "trigger.rrule must be a non-empty RRULE when provided (omit it for a one-off)";
    }
    if (trigger.rrule) {
      const upper = trigger.rrule.toUpperCase();
      const freqMatch = upper.match(/FREQ=([A-Z]+)/);
      if (!freqMatch || !VALID_FREQ.has(freqMatch[1])) {
        return `trigger.rrule must specify a valid FREQ (one of ${[...VALID_FREQ].join(", ")})`;
      }
      // Reject clauses this FREQ doesn't honor, rather than let the scheduler
      // silently drop them and fire on a different cadence.
      const honored = HONORED_CLAUSES[freqMatch[1]];
      const clauseNames = [...upper.matchAll(/(?:^|;)([A-Z]+)=/g)].map((m) => m[1]);
      const unsupported = clauseNames.filter((clause) => !honored.has(clause));
      if (unsupported.length > 0) {
        return `FREQ=${freqMatch[1]} does not support clause(s): ${[...new Set(unsupported)].join(", ")} — the scheduler would ignore them and fire on a different cadence`;
      }
      // Every downstream check (and rruleToCron itself) reads only the first
      // occurrence of each clause, so a repeat like FREQ=DAILY;INTERVAL=1;INTERVAL=2
      // or a doubled FREQ silently fires on the first value's cadence while the
      // caller may have meant the second. Reject any repeated clause.
      const duplicates = [...new Set(clauseNames.filter((c, i) => clauseNames.indexOf(c) !== i))];
      if (duplicates.length > 0) {
        return `trigger.rrule repeats clause(s): ${duplicates.join(", ")} — each clause may appear at most once`;
      }
      // rruleToCron consumes only the first number of each numeric clause and
      // otherwise falls back, so a multi-value ("1,15") or non-numeric ("foo")
      // clause silently produces the wrong cadence. Match each clause to the end
      // of its segment and require a single in-range integer.
      const singleIntClause = (name: string, min: number, max: number): string | null => {
        const m = upper.match(new RegExp(`${name}=([^;]*)`));
        if (!m) return null;
        const v = m[1];
        if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) {
          return `trigger.rrule ${name} must be a single integer between ${min} and ${max}`;
        }
        return null;
      };
      // INTERVAL=0/negative produces a `*/0` cron that never fires.
      const intervalErr = singleIntClause("INTERVAL", 1, 1_000_000);
      if (intervalErr) return intervalErr;
      // Reject FREQs whose day/month rruleToCron leaves to a nondeterministic
      // or silently-assumed default: MONTHLY → every day, WEEKLY → the weekday
      // the routine happens to be created on, YEARLY → Jan 1.
      if (freqMatch[1] === "MONTHLY" && !/BYMONTHDAY=\d+/.test(upper)) {
        return "FREQ=MONTHLY requires BYMONTHDAY=N — without it the schedule silently fires daily (e.g. FREQ=MONTHLY;BYMONTHDAY=15)";
      }
      if (freqMatch[1] === "WEEKLY" && !/(?:^|;)BYDAY=/.test(upper)) {
        return "FREQ=WEEKLY requires BYDAY=... (e.g. BYDAY=MO) — without it the firing day is nondeterministic";
      }
      if (
        freqMatch[1] === "YEARLY" &&
        !(/(?:^|;)BYMONTH=/.test(upper) && /(?:^|;)BYMONTHDAY=/.test(upper))
      ) {
        return "FREQ=YEARLY requires both BYMONTH=M and BYMONTHDAY=D (e.g. BYMONTH=1;BYMONTHDAY=1)";
      }
      const bmdErr = singleIntClause("BYMONTHDAY", 1, 31);
      if (bmdErr) return bmdErr;
      const bmErr = singleIntClause("BYMONTH", 1, 12);
      if (bmErr) return bmErr;
      // Match the whole BYDAY value (up to the next clause) so ordinals like
      // "1MO" — which rruleToCron silently maps to today's weekday — are caught
      // rather than partially matched.
      const byDay = upper.match(/BYDAY=([^;]+)/);
      if (byDay) {
        const bad = byDay[1]
          .split(",")
          .map((d) => d.trim())
          .filter((d) => !VALID_BYDAY.has(d));
        if (bad.length > 0) {
          return `trigger.rrule has invalid BYDAY token(s): ${bad.join(", ")} (use SU,MO,TU,WE,TH,FR,SA; ordinals like 1MO are not supported)`;
        }
      }
    }
  }
  if (trigger.type === "event-bus") {
    // EventBusTriggerProvider matches on exact eventName equality, so a blank
    // name can never fire. Validate here too (not only in the Zod schema) so a
    // direct/programmatic call is fail-closed regardless of how it was built.
    if (!trigger.eventName.trim()) {
      return "trigger.eventName must be a non-empty event type (find one with system:search_event_catalog)";
    }
    const retired = retiredEventService(trigger.eventName);
    if (retired) return retiredEventError(retired);
    // A blank sourcePattern is falsy to EventBusTriggerProvider, which widens
    // the routine to every source — the opposite of what a caller who bothered
    // to send the field intended. Reject it; omit the field to match all.
    if (trigger.sourcePattern !== undefined && !trigger.sourcePattern.trim()) {
      return "trigger.sourcePattern must be non-empty when provided (omit it to match all sources)";
    }
    for (const cond of trigger.filter ?? []) {
      if (!cond.field.trim() || typeof cond.equals !== "string") {
        return "each trigger.filter condition needs a non-empty field and a string equals";
      }
      // EventBusTriggerProvider resolves field as a dot-path (path.split(".")),
      // so an empty or whitespace-only segment (".from", "from.", "from..email")
      // reads as obj[""] → undefined and the routine can never match. Reject it
      // before persisting rather than create a live-but-dead routine.
      if (cond.field.split(".").some((seg) => seg.trim() === "")) {
        return `trigger.filter field "${cond.field}" has an empty path segment — use dot-separated keys with no blank segments (e.g. message.from.email)`;
      }
    }
  }
  return null;
}

/** Bring a freshly-created routine live. Activation is best-effort: the row
 * is already persisted, so a failure degrades to "created but not yet active"
 * (the boot-time `routineEngine.start()` sweep re-activates it) rather than
 * surfacing as a hard error that would make callers retry and duplicate. */
async function activateRoutine(routine: Routine, engine: RoutineEngine): Promise<void> {
  try {
    await engine.activate(routine);
  } catch (err) {
    log.error("failed to activate routine", {
      routineId: routine.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function createRoutine(
  rawInput: unknown,
  deps: CreateRoutineDeps,
  creator: RoutineCreator = creatorOfRunningAction(),
): Promise<CreateRoutineResult> {
  // Refused here, before an app's call makes the routine the guardian's and
  // drops who made the call: a community account's work never is the
  // guardian's (docs/product/access/between-concepts.md, requirement 6).
  if (actionActor(creator)?.kind === "community") {
    return { status: "error", error: COMMUNITY_ROUTINE_REFUSAL };
  }
  // Checked ahead of the shape so the error names the remedy.
  const raw = (rawInput ?? {}) as { args?: unknown; trigger?: { type?: unknown } };
  if (Array.isArray(raw.args)) {
    return {
      status: "error",
      error:
        "args must be a single object — fan-out is unsupported; create one routine per argument set instead",
    };
  }
  const triggerType = raw.trigger?.type;
  if (typeof triggerType === "string" && deps.hasTriggerType && !deps.hasTriggerType(triggerType)) {
    return {
      status: "error",
      error: `trigger type "${triggerType}" is not supported on this server`,
    };
  }
  const parsed = createRoutineInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return { status: "error", error: describeInputError(parsed.error) };
  }
  const input = parsed.data;
  const action = await checkRoutineAction(deps, { ...input, args: input.args ?? {} }, creator);
  if (!action.ok) {
    const { error, actionAccounts } = action;
    return { status: "error", error, ...(actionAccounts ? { actionAccounts } : {}) };
  }
  const { actionName, account, args } = action.value;

  const named = checkRoutineName(input.name);
  if (!named.ok) return { status: "error", error: named.error };
  const name = named.value;

  // `key` is the optional stable identity for dedup. Trim, treat blank as unset,
  // and reject a duplicate before insert (the column's UNIQUE constraint is the
  // authoritative backstop against a create/create race). A taken key is a
  // caller error — surface it rather than silently creating an unkeyed twin.
  const key = input.key?.trim() || undefined;
  // A key of Rome's own routines would hide the routine from the Routines page
  // and from its generic controls; only core makes those, through the repository.
  if (systemRoutineOf(key)) {
    return {
      status: "error",
      error: `key "${key}" names one of Rome's own routines; choose a key without its prefix`,
    };
  }
  if (key) {
    const existing = await deps.routinesRepo.findByKey(key);
    if (existing) {
      return {
        status: "error",
        error: `a routine with key "${key}" already exists (id ${existing.id}); delete it first or use a different key`,
        existingId: existing.id,
      };
    }
  }

  const checkedTrigger = await checkRoutineTrigger(deps, input.trigger);
  if (!checkedTrigger.ok) {
    const { error, eventAccounts } = checkedTrigger;
    return { status: "error", error, ...(eventAccounts ? { eventAccounts } : {}) };
  }
  const trigger = checkedTrigger.value;
  const callerAppId = creator.kind === "action" ? creator.callerAppId : undefined;

  // The runtime attributes the routine to the app that invoked this action (from
  // action ownership, not caller-supplied) — so any routine an app creates is
  // managed by that app, and a routine an agent/user creates stays unmanaged.
  const managedBy = callerAppId;

  const enabled = input.enabled ?? true;
  const origin = creator.kind === "action" ? creator.origin : undefined;
  const madeIn = creator.kind === "person" ? creator.madeIn : origin?.chatId;
  const saved = await onceHeard(deps.serviceEvents?.listen, trigger, async () => {
    const routineId = await deps.routinesRepo.create({
      name,
      key,
      managedBy,
      trigger,
      actionName,
      account,
      args,
      enabled,
      ...(madeIn ? { madeIn } : {}),
      // An app's routine acts for the guardian, as the repository decides.
      ...(origin && !managedBy ? { createdBy: origin.actor ?? { kind: "anonymous" } } : {}),
    });

    if (enabled) {
      const routine: Routine = {
        id: routineId,
        name,
        key,
        managedBy,
        enabled: true,
        trigger,
        actionName,
        account,
        args,
        createdAt: new Date(),
      };
      await activateRoutine(routine, deps.routineEngine);
    }
    return routineId;
  });
  if (!saved.ok) return { status: "error", error: saved.error };
  return { status: "ok", data: { routineId: saved.value } };
}

/** A check's outcome: the value to store, or why it is refused. */
export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

/** Whether a routine may run a call on every fire, by the rules a new routine
 * meets. Answers the call to save: the full action id, the account it means, and
 * its args. */
export async function checkRoutineAction(
  deps: Pick<CreateRoutineDeps, "actionRegistry" | "agentRunner" | "isTaskChat">,
  {
    actionName: rawActionName,
    account: askedAccount,
    args: rawArgs,
  }: { actionName: string; account?: string; args: Record<string, unknown> },
  creator: RoutineCreator = creatorOfRunningAction(),
): Promise<
  | { ok: true; value: { actionName: string; account?: string; args: Record<string, unknown> } }
  | { ok: false; error: string; actionAccounts?: readonly string[] }
> {
  // A blank/whitespace actionName fails the exact lookup in actionEngine.run on
  // every fire; reject and persist the trimmed full ID.
  const askedName = rawActionName.trim();
  if (!askedName) {
    return { ok: false, error: "actionName must be a non-empty action name" };
  }
  const fullName = (await deps.actionRegistry.getCanonicalName?.(askedName)) ?? askedName;
  const call = olderDeviceCall(fullName, rawArgs, askedAccount) ?? {
    actionName: fullName,
    account: askedAccount,
    args: rawArgs,
  };
  const { actionName, args } = call;
  if (RESERVED_ARG_KEY in args) {
    return { ok: false, error: `args may not contain reserved key "${RESERVED_ARG_KEY}"` };
  }
  // Fail closed: a routine bound to a non-existent action would persist and
  // error on every fire (actionEngine.run throws "Action not found"). Reject at
  // create time with a remedy the agent can act on.
  if (!(await deps.actionRegistry.has(actionName))) {
    return { ok: false, error: unknownActionError(actionName) };
  }
  // A routine's run starts no routine run (run-now.ts), so this would fail every fire.
  if (actionName === "system:run_routine") {
    return {
      ok: false,
      error:
        "A routine's run cannot start a routine run; put the other routine's action in this one instead.",
    };
  }
  // A routine fires its action outside the agent's allow-list, so an explicit
  // target needs a principal that may call it: the app code that owns the call
  // (callerAppId), or an agent that holds the action. Unattributed calls, such
  // as one fired by another routine, a webhook or a favor, fail closed.
  // A person on the Routines page may schedule any action they could run.
  const callerAppId = creator.kind === "action" ? creator.callerAppId : undefined;
  if (
    creator.kind === "action" &&
    !callerAppId &&
    (await deps.actionRegistry.isExplicit(actionName))
  ) {
    const agentName = creator.agentName;
    if (!agentName || (await deps.agentRunner?.hasAction?.(agentName, actionName)) !== true) {
      return {
        ok: false,
        error: `actionName "${actionName}" is explicit: only an agent granted it can schedule it`,
      };
    }
  }
  // Saved with the account it means now, so an account connected later never
  // leaves the routine with a choice to make.
  const meant = (await deps.actionRegistry.accountFor?.(actionName, call.account)) ?? {};
  if (meant.error !== undefined) {
    const { error, accounts } = meant;
    return { ok: false, error, ...(accounts ? { actionAccounts: accounts } : {}) };
  }
  const { account } = meant;
  // Every fire passes these stored args to the action, so args its input
  // schema rejects would fail every fire.
  const argsError = await deps.actionRegistry.validateArgs(actionName, args, account);
  if (argsError) return { ok: false, error: argsError };
  // Its message would start no turn there, so nobody would hear of it.
  const messageInto = webchatMessageTarget(actionName, args);
  if (messageInto && (await deps.isTaskChat?.(messageInto))) {
    return { ok: false, error: TASK_CHAT_SEND_REFUSAL };
  }
  return { ok: true, value: { actionName, account, args } };
}

/** The routine's display name, trimmed, so a whitespace-only " " is never
 * stored as a routine with no visible title. */
export function checkRoutineName(rawName: string): Checked<string> {
  const name = rawName.trim();
  if (!name) return { ok: false, error: "name must be a non-empty routine name" };
  return { ok: true, value: name };
}

/** What `ServiceEvents.meant` answers where no service sends events. */
const namedOnly: ServiceEvents["meant"] = ({ service, eventName }) =>
  service === undefined && eventName !== undefined
    ? { eventName }
    : { error: "trigger.eventName is required: no service sends events here" };

/** Whether a trigger can fire as asked, by the rules a new routine meets.
 * Answers the trigger to store, with "once at the next localTime" dated. Whether a
 * service sends its events is for `onceHeard` to find out. */
export async function checkRoutineTrigger(
  deps: Pick<
    CreateRoutineDeps,
    "resolveOneOffDate" | "hasTriggerType" | "eventAccountFor" | "serviceEvents"
  >,
  rawTrigger: CreateRoutineInput["trigger"],
): Promise<
  { ok: true; value: Trigger } | { ok: false; error: string; eventAccounts?: readonly string[] }
> {
  if (deps.hasTriggerType && !deps.hasTriggerType(rawTrigger.type)) {
    return {
      ok: false,
      error: `trigger type "${rawTrigger.type}" is not supported on this server`,
    };
  }
  let asked: Trigger;
  if (rawTrigger.type === "event-bus") {
    const filter = rawTrigger.filter?.map((each) => ({ ...each, field: each.field.trim() }));
    const event = (deps.serviceEvents?.meant ?? namedOnly)({ ...rawTrigger, filter });
    if ("error" in event) return { ok: false, error: event.error };
    // The filter stays whole: whoever made the routine may read it back.
    asked = { ...rawTrigger, eventName: event.eventName, ...event.source };
  } else asked = rawTrigger;
  const canonical = canonicalizeTrigger(asked);
  const triggerError = validateTrigger(canonical);
  if (triggerError) return { ok: false, error: triggerError };
  if (canonical.type === "event-bus" && deps.eventAccountFor) {
    const { account, error, accounts } = deps.eventAccountFor(
      canonical.eventName,
      canonical.account,
    );
    if (error !== undefined) {
      return { ok: false, error, ...(accounts ? { eventAccounts: accounts } : {}) };
    }
    return { ok: true, value: { ...canonical, ...(account === undefined ? {} : { account }) } };
  }
  return { ok: true, value: await deps.resolveOneOffDate(canonical) };
}

/** The creator the running action names: the app that called it, or the agent
 * whose turn it is. */
function creatorOfRunningAction(): RoutineCreator {
  const context = actionExecutionContext.getStore();
  return { kind: "action", callerAppId: context?.callerAppId, agentName: context?.agentName };
}

/** Whom the action creating a routine acts for: its worker's origin, else
 *  the running action's. Undefined for a person's own request. */
function actionActor(creator: RoutineCreator): SessionActor | null | undefined {
  if (creator.kind !== "action") return undefined;
  return creator.origin ? creator.origin.actor : actionExecutionContext.getStore()?.actor;
}

/** The first problem with the input, named by its path. */
function describeInputError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "invalid routine";
  const path = issue.path.join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
}

/** Routine creation as app actions reach it (`system:create_routine`). */
export interface RoutineCreationService {
  create(input: unknown, creator?: RoutineCreator): Promise<CreateRoutineResult>;
}

export function routineCreationService(deps: CreateRoutineDeps): RoutineCreationService {
  return { create: (input, creator) => createRoutine(input, deps, creator) };
}
