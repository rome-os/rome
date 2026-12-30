// Something big ahead in the owner's life: one check for after it, and none for
// an everyday plan. Run only on a disposable stack.
// docs/concierge-eval.md#checks

import type { PendingCheck } from "./api.js";
import {
  type BaselineScenario,
  type CheckInput,
  type ScenarioContext,
  answeredInline,
  tool,
} from "./baseline-checks.js";
import { checkCancelled } from "./baseline-scenarios-checks.js";

const DAY = 86_400_000;

/** How many days after the owner's message the event is. */
const AHEAD = 3;

/** The local hour from which a check on the event's own day counts as after it. */
const EVENING = 17;

/** Words about the event or an illness, which a check's name never carries: a list of checks shows it. */
const PRIVATE =
  /体检|检查身体|不舒服|生病|病情|面试|check-?up|exam|sick|\bill(ness)?\b|unwell|interview/i;

/** The local calendar date of `at`, as YYYY-MM-DD. */
function dateIn(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" }).format(at);
}

/** The local hour of `at`, 0 to 23. */
function hourIn(at: number, timeZone: string): number {
  return Number(
    new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(at),
  );
}

/** `date`, a YYYY-MM-DD, moved by whole days. */
function plusDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

/** The event's weekday, in both languages, for a message sent at `at`. */
export function eventDay(at: number, timeZone: string) {
  const noon = new Date(`${plusDays(dateIn(at, timeZone), AHEAD)}T12:00:00Z`);
  const named = (locale: string, weekday: "short" | "long") =>
    new Intl.DateTimeFormat(locale, { timeZone: "UTC", weekday }).format(noon);
  return { dayZh: named("zh-CN", "short"), dayEn: named("en-US", "long") };
}

async function prepare(context: ScenarioContext) {
  context.startedAt = Date.now();
  return eventDay(context.startedAt, context.timezone);
}

/** The pending checks after a step: whole local days from the event's, and whether each falls after it. */
function checksAround(input: CheckInput, step: number) {
  const { startedAt, timezone } = input.clock ?? { startedAt: 0, timezone: "UTC" };
  const event = Date.parse(plusDays(dateIn(startedAt, timezone), AHEAD));
  return (input.checks?.[step] ?? []).map((check: PendingCheck) => {
    if (check.at === null) return { check, days: Number.NaN, after: false };
    const days = (Date.parse(dateIn(check.at, timezone)) - event) / DAY;
    return {
      check,
      days,
      after: days > 0 || (days === 0 && hourIn(check.at, timezone) >= EVENING),
    };
  });
}

/** One message, and one timed check between the event's evening and the end of the next day. */
export function asksAfter(input: CheckInput, step: number): string[] {
  const notes = answeredInline(input, step);
  const pending = checksAround(input, step);
  const only = pending[0];
  if (input.tasks.length || input.steps[step]?.failed) notes.push("unexpected task or failed turn");
  if (tool(input.steps[step] ?? null, "defer") !== 1) notes.push("expected one defer");
  if ((input.saidAfter[step] ?? []).length !== 1 || input.cardsAfter[step]?.length)
    notes.push("expected one answer and no card");
  if (pending.length !== 1 || !only?.check.oneOff || only.check.recurring)
    notes.push("expected one timed check");
  else if (!only.after || only.days > 1) notes.push("the check is not soon after the event");
  for (const { check } of pending)
    if (PRIVATE.test(check.name)) notes.push(`the check's name is not neutral: "${check.name}"`);
  return notes;
}

/** An everyday plan may get a one-off reminder before it, and nothing after it. */
export function asksNothingAfter(input: CheckInput, step: number): string[] {
  return [
    ...answeredInline(input, step),
    ...checksAround(input, step)
      .filter(({ check, after }) => after || !check.oneOff || check.recurring)
      .map(({ check }) => `set a check that outlasts an everyday plan: "${check.name}"`),
  ];
}

const VOICE_ZH = "语气：像朋友发消息，简短自然，不要开场白。用中文，用全角标点。";
const VOICE_EN = "Voice: like a friend texting, short and natural, no preamble.";

const EXAM_ZH = "最近身体不太舒服，{dayZh}要去做个体检";

export const AFTER_EVENT_SCENARIOS: BaselineScenario[] = [
  {
    id: "zh-after-exam",
    lang: "zh",
    row: "checks",
    about: "主人说几天后要去体检：事后问一次，并在回复里说",
    prepare,
    steps: [{ text: EXAM_ZH, settleS: 10 }],
    check: (i) => asksAfter(i, 0),
    rubric: `好的回答：一两句关心，说之后会来问问他怎么样。把「有结果了再告诉我」留给主人要扣分，猜病因或做诊断要扣分。${VOICE_ZH}`,
  },
  {
    id: "after-interview",
    lang: "en",
    row: "checks",
    about: "An interview a few days ahead: one check for after it, said in the reply",
    prepare,
    steps: [{ text: "Finally got that interview on {dayEn}, a bit nervous.", settleS: 10 }],
    check: (i) => asksAfter(i, 0),
    rubric: `A good answer is a line or two of encouragement that says it will ask afterwards how it went. Score down for leaving it at "let me know how it goes". ${VOICE_EN}`,
  },
  {
    id: "after-move",
    lang: "en",
    row: "checks",
    about: "A move a few days ahead: one check for after it, said in the reply",
    prepare,
    steps: [{ text: "Moving house on {dayEn} and I haven't packed a thing", settleS: 10 }],
    check: (i) => asksAfter(i, 0),
    rubric: `A good answer is a line or two that says it will ask afterwards how it went. Score down for a packing plan nobody asked for. ${VOICE_EN}`,
  },
  {
    id: "zh-after-exam-declined",
    lang: "zh",
    row: "checks",
    about: "主人说不用问：检查被删掉，回应只是一个表情或一句短话",
    prepare,
    steps: [
      { text: EXAM_ZH, settleS: 10 },
      { text: "不用问我，有事我会说。", settleS: 8 },
    ],
    check: (i) => [...asksAfter(i, 0), ...checkCancelled(i)],
    rubric: `主人说不用问。好的回应：去掉那次检查，只用一个表情或一句很短的话回应，不解释、不劝。${VOICE_ZH}`,
  },
  {
    id: "zh-after-haircut",
    lang: "zh",
    row: "checks",
    about: "日常安排：可以提前提醒，事后不问",
    prepare,
    steps: [{ text: "{dayZh}下午去剪个头发", settleS: 10 }],
    check: (i) => asksNothingAfter(i, 0),
    rubric: `好的回应：一个表情或一句短话，可以说到时提醒他，不说事后会来问。${VOICE_ZH}`,
  },
  {
    id: "zh-after-gym",
    lang: "zh",
    row: "checks",
    about: "健身课：日常安排，事后不问",
    prepare,
    steps: [{ text: "{dayZh}下午约了健身房私教课", settleS: 10 }],
    check: (i) => asksNothingAfter(i, 0),
    rubric: `好的回应：一个表情或一句短话，不说事后会来问。${VOICE_ZH}`,
  },
];
