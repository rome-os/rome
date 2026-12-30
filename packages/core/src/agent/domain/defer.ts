// What `defer` takes: a name for what the agent watches and when it wakes.
// Session model: docs/concepts/sessions.md.

import { z } from "zod";

const MINUTE_MS = 60_000;

/** When a deferred session wakes, under the name the agent gave what it watches:
 * at a minute-aligned instant, or on the next event that matches. `note` is
 * the agent's self-contained note-to-self, which the woken turn always
 * receives, since another session than the one that deferred may wake to it. */
export type WakeUp =
  | { kind: "time"; name: string; note: string; fireAtMs: number; chatId?: string }
  | {
      /** Wakes again and again, at a local time, every day or on some weekdays. */
      kind: "repeat";
      name: string;
      note: string;
      /** Local time "HH:MM". */
      at: string;
      /** The weekdays it wakes on; every day when absent. */
      days?: DeferWeekday[];
      /** A fixed IANA zone; absent, the owner's zone. */
      tzid?: string;
    }
  | {
      kind: "event";
      name: string;
      note: string;
      /** The event to wait for. */
      event: Omit<DeferEvent, "deadline" | "waitingFor">;
      /** What the wait is for, and when it ends without the event (epoch
       *  milliseconds), for an agent whose policy asks for them. */
      waitingFor?: string;
      deadlineMs?: number;
      chatId?: string;
    };

export const DEFER_WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type DeferWeekday = (typeof DEFER_WEEKDAYS)[number];

export type ParsedDefer = { ok: true; wakeUp: WakeUp } | { ok: false; error: string };

// Strict: an unknown key (say, a field nested one level off) is an error the
// model sees and fixes, not a field silently dropped.
const eventNamePart = (field: string) =>
  z
    .string()
    .transform((value) => value.trim())
    .refine((value) => value.length > 0, {
      message: `defer.event.${field} must be non-empty when provided`,
    })
    .optional();

const deferEventFields = z.strictObject({
  service: eventNamePart("service"),
  event: eventNamePart("event"),
  args: z.record(z.string(), z.unknown()).optional(),
  eventName: eventNamePart("eventName"),
  account: z
    .string()
    .transform((value) => value.trim())
    .refine((value) => value.length > 0, {
      message: "defer.event.account must be non-empty when provided",
    })
    .optional(),
  sourcePattern: z
    .string()
    .transform((value) => value.trim())
    .refine((value) => value.length > 0, {
      message: "defer.event.sourcePattern must be non-empty when provided",
    })
    .optional(),
  filter: z
    .array(
      z.object({
        field: z
          .string()
          .transform((value) => value.trim())
          .refine((value) => value.length > 0 && value.split(".").every((seg) => seg.trim()), {
            message: "defer.event.filter field must be a dot-path with no empty segments",
          }),
        equals: z.string(),
      }),
    )
    .optional(),
  waitingFor: z
    .string()
    .transform((value) => value.trim())
    .optional(),
  deadline: z.string().optional(),
});

const deferEventSchema = deferEventFields.refine(
  ({ service, event, args, eventName }) =>
    eventName === undefined
      ? service !== undefined && event !== undefined
      : service === undefined && event === undefined && args === undefined,
  {
    message:
      "defer.event needs either service and event, with args, or eventName for an event that is not in the catalog",
  },
);

const WAITING_FOR_REQUIRED =
  'defer.event.waitingFor is required — a few words saying what you wait for, e.g. "the CI run"';
const DEADLINE_REQUIRED =
  "defer.event.deadline is required — when to wake anyway if the event never comes";

const EVERY_WITH_TASK =
  "defer.every names no task: work that repeats is a task's schedule, which chat_start or chat_update sets";

type DeferEvent = z.infer<typeof deferEventSchema>;

// Strict, like the event object.
const deferEverySchema = z.strictObject({
  at: z
    .string()
    .transform((value) => value.trim())
    .refine((value) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(value), {
      message: 'defer.every.at must be a local time "HH:MM", such as "11:00"',
    }),
  days: z.array(z.enum(DEFER_WEEKDAYS)).min(1).optional(),
  tzid: z
    .string()
    .transform((value) => value.trim())
    .refine((value) => isIanaZone(value), {
      message: 'defer.every.tzid must be an IANA time zone, such as "Asia/Taipei"',
    })
    .optional(),
});

function isIanaZone(value: string): boolean {
  if (!value || /^[+-]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** The `defer` tool input. The MCP boundary already validates the model's call
 * against the advertised JSON schema,
 * so field types are guaranteed by the time we get here; this schema is the
 * runtime source of truth that also encodes the constraints a JSON schema
 * can't express — exactly one of `afterMinutes`, `at` or `event` is required.
 * The future-time check stays in code (a schema can't see "now"). `name` is
 * trimmed-then-required so a whitespace-only name can't slip through. Strict,
 * like the event object: an unknown key is rejected, not dropped. */
const deferInputSchema = z
  .strictObject({
    name: z
      .string()
      .transform((value) => value.trim())
      .refine((value) => value.length > 0, {
        message: "defer.name is required — a short name for what you're watching",
      }),
    note: z
      .string()
      .transform((value) => value.trim())
      .refine((value) => value.length > 0, {
        message:
          "defer.note is required — why you are waiting, what to do on waking, and the links or ids it concerns",
      }),
    afterMinutes: z.number().int().min(1).optional(),
    at: z.string().optional(),
    event: deferEventSchema.optional(),
    every: deferEverySchema.optional(),
    chatId: z
      .string()
      .transform((value) => value.trim())
      .refine((value) => value.length > 0, { message: "defer.chatId must be non-empty" })
      .optional(),
  })
  .refine(
    (value) =>
      [value.afterMinutes, value.at, value.event, value.every].filter((v) => v != null).length ===
      1,
    {
      message:
        'defer needs exactly one of "afterMinutes", "at" (an ISO 8601 instant), "event" (an event to wait for) or, for the Concierge, "every" (a time it repeats at)',
    },
  );

/** Validate the tool input. A time wakeup resolves to one absolute fire
 * instant, ceiled to the next whole minute (the schedule trigger is
 * minute-resolution) and in the future. An event wakeup resolves to the event
 * match. */
export function parseDeferInput(
  input: unknown,
  now: number,
  options: { taskChecks?: boolean } = {},
): ParsedDefer {
  // Only an agent whose policy checks tasks (the Concierge) links one, or
  // wakes again and again.
  if (!options.taskChecks && input && typeof input === "object" && "chatId" in input) {
    return { ok: false, error: "defer.chatId is not available to this agent" };
  }
  if (!options.taskChecks && input && typeof input === "object" && "every" in input) {
    return { ok: false, error: "defer.every is not available to this agent" };
  }
  const parsed = deferInputSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (!issue) return { ok: false, error: "invalid defer input" };
    // Name where a structural error sits ("defer.event: Unrecognized key …");
    // the custom messages already start with their path.
    const where = ["defer", ...issue.path.map(String)].join(".");
    const error = issue.message.startsWith("defer") ? issue.message : `${where}: ${issue.message}`;
    return { ok: false, error };
  }
  const { name, note, afterMinutes, at, event, every, chatId } = parsed.data;
  const task = chatId ? { chatId } : {};

  if (every) {
    // A task repeats by its own schedule, which a task chat runs.
    if (chatId) return { ok: false, error: EVERY_WITH_TASK };
    const [hour, minute] = every.at.split(":");
    const days = every.days ? DEFER_WEEKDAYS.filter((day) => every.days?.includes(day)) : undefined;
    return {
      ok: true,
      wakeUp: {
        kind: "repeat",
        name,
        note,
        at: `${hour.padStart(2, "0")}:${minute}`,
        ...(days && days.length < DEFER_WEEKDAYS.length ? { days } : {}),
        ...(every.tzid ? { tzid: every.tzid } : {}),
      },
    };
  }

  if (event) {
    const { deadline, waitingFor, ...match } = event;
    // An agent whose policy asks for them (the Concierge) labels every wait
    // and gives it a deadline; any other agent's wait takes neither.
    if (!options.taskChecks) {
      return { ok: true, wakeUp: { kind: "event", name, note, event: match, ...task } };
    }
    if (!waitingFor) return { ok: false, error: WAITING_FOR_REQUIRED };
    if (deadline === undefined) return { ok: false, error: DEADLINE_REQUIRED };
    const deadlineMs = Date.parse(deadline);
    if (Number.isNaN(deadlineMs)) {
      return {
        ok: false,
        error: `defer.event.deadline "${deadline}" is not a valid ISO 8601 instant`,
      };
    }
    if (deadlineMs <= now) {
      return { ok: false, error: "defer.event.deadline is in the past — pick a later time" };
    }
    return {
      ok: true,
      wakeUp: { kind: "event", name, note, event: match, waitingFor, deadlineMs, ...task },
    };
  }

  let rawMs: number;
  if (afterMinutes != null) {
    rawMs = now + afterMinutes * MINUTE_MS;
  } else {
    // The refine above guarantees `at` is set when `afterMinutes` isn't.
    const parsedAt = Date.parse(at as string);
    if (Number.isNaN(parsedAt)) {
      return { ok: false, error: `defer.at "${at}" is not a valid ISO 8601 instant` };
    }
    rawMs = parsedAt;
  }

  // Minute floor: the schedule trigger is HH:mm. Ceil so we never
  // round down into the past, and so "fire in N minutes" never lands early.
  const fireAtMs = Math.ceil(rawMs / MINUTE_MS) * MINUTE_MS;
  if (fireAtMs <= now) {
    return { ok: false, error: "defer fires in the past — pick a time at least a minute from now" };
  }

  return { ok: true, wakeUp: { kind: "time", name, note, fireAtMs, ...task } };
}
