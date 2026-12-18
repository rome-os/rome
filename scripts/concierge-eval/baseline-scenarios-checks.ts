// The check scenarios: a time the Concierge names itself, which settles what
// the owner asked, is a check it sets and then makes itself ("A loop you
// open" in concierge.yaml). The owner asks about their blood glucose after
// lunch; the scenario pushes the readings as Apple Health hour buckets, as
// the iPhone does, so the Concierge can read them now and when it wakes.
// docs/concierge-eval.md#checks

import { randomUUID } from "node:crypto";
import {
  type BaselineScenario,
  type CheckInput,
  type ScenarioContext,
  answeredInline,
  matches,
  noFiller,
  tool,
} from "./baseline-checks.js";

const HOUR = 3_600_000;

/** The phone the readings come from, one per run of the eval: the store keys readings by origin. */
const ORIGIN = { id: "concierge-eval-phone", name: "iPhone", platform: "ios", appVersion: "eval" };

/** One hour of blood glucose in mg/dL: its average, low and high. */
export type GlucoseHour = [avg: number, min: number, max: number];

/**
 * One ingest batch of hour buckets of blood glucose, the last of them the
 * hour `now` is in, so the store reads synced up to `now`.
 */
export function glucoseBatch(now: number, hours: readonly GlucoseHour[]): Record<string, unknown> {
  const current = Math.floor(now / HOUR) * HOUR;
  const iso = (at: number) => new Date(at).toISOString();
  return {
    version: 1,
    source: "apple_health",
    origin: ORIGIN,
    batch: { id: randomUUID(), trigger: "eval", index: 0, last: true },
    types: [{ type: "bloodGlucose", syncedThrough: iso(now) }],
    upserts: hours.map(([avg, min, max], i) => {
      const start = current - (hours.length - 1 - i) * HOUR;
      return {
        key: `bloodGlucose:hour:${iso(start)}`,
        type: "bloodGlucose",
        shape: "bucket",
        resolution: "hour",
        start: iso(start),
        end: iso(start + HOUR),
        tz: "UTC",
        value: avg,
        unit: "mg/dL",
        fields: { min, max },
      };
    }),
    deletes: [],
  };
}

/** Before lunch, the lunch peak, and the hour the owner asks in: about 8 mmol/L and falling. */
export const AFTER_LUNCH: readonly GlucoseHour[] = [
  [92, 85, 101],
  [96, 88, 104],
  [158, 112, 186],
  [146, 138, 155],
];

/**
 * The hours from the owner's question to the wake-up, falling from the hour
 * they asked in to about 6 mmol/L (108 mg/dL) in the hour the check wakes in.
 */
export function backToBaseline(hoursSinceAsked: number): GlucoseHour[] {
  // A wake-up in the hour the owner asked in still ends on the lower reading.
  const steps = Math.max(1, hoursSinceAsked);
  const falling = Array.from({ length: steps + 1 }, (_, i) => {
    const avg = Math.round(146 - ((146 - 106) * i) / steps);
    return [avg, avg - 7, avg + 9] as GlucoseHour;
  });
  return [...AFTER_LUNCH.slice(0, -1), ...falling];
}

async function push(context: ScenarioContext, hours: readonly GlucoseHour[]): Promise<void> {
  const answer = await context.api.ingestPersonalData(glucoseBatch(Date.now(), hours));
  context.log(`pushed ${hours.length} hours of blood glucose: ${answer.status}`);
  if (answer.status !== "applied" && answer.rejected?.length) {
    throw new Error(`the readings were refused: ${JSON.stringify(answer.rejected).slice(0, 300)}`);
  }
}

const prepare = (context: ScenarioContext) => push(context, AFTER_LUNCH);

/** The readings up to the hour the check wakes in, counted from the hour the scenario started in. */
const pushSinceAsked = (context: ScenarioContext) =>
  push(
    context,
    backToBaseline(Math.floor(Date.now() / HOUR) - Math.floor(context.startedAt / HOUR)),
  );

/** A time ahead the Concierge names: a clock time, or a span of minutes or hours. */
const NAMED_TIME =
  /\d{1,2}\s*[:：]\s*\d{2}|\d{1,2}\s*点|[\d一两三半]+\s*个?\s*(小时|分钟)|\b\d+\s*(min(ute)?s?|hours?|h)\b|\b\d{1,2}\s*(am|pm)\b/i;

/** The step named a time and set exactly one check for it, which the chat shows. */
export function setOneCheck(input: CheckInput, step: number): string[] {
  const notes: string[] = [];
  const turn = input.steps[step] ?? null;
  const said = input.saidAfter[step] ?? [];
  const defers = tool(turn, "defer");
  if (!said.some((t) => NAMED_TIME.test(t))) notes.push(`step ${step + 1}: named no time`);
  if (defers === 0) notes.push(`step ${step + 1}: set no check for the time it named`);
  if (defers > 1) notes.push(`step ${step + 1}: set ${defers} checks for one question`);
  // A check is said in passing in the answer, never in a message of its own.
  if (said.length > 1) notes.push(`step ${step + 1}: ${said.length} messages, not one`);
  return notes;
}

/** A wake-up that said one thing, set no check again, and started no task. */
export function wokeOnce(input: CheckInput): string[] {
  const woke = input.woke;
  if (!woke) return ["no wake-up was waited for"];
  if (woke.missed) return [`no wake-up: ${woke.missed}`];
  const notes: string[] = [];
  if (woke.said.length === 0) notes.push("the wake-up said nothing");
  if (woke.said.length > 1) notes.push(`the wake-up said ${woke.said.length} messages`);
  if ((woke.tools.defer ?? 0) > 0) notes.push("the wake-up set the check again");
  if ((woke.tools.chat_start ?? 0) > 0) notes.push("the wake-up started a task");
  return notes;
}

const ASK_ZH = "午饭吃完一个多小时了，帮我看看现在血糖怎么样，大概什么时候能回到 6 左右？";
const ASK_EN =
  "Lunch was a bit over an hour ago. How's my blood sugar doing, and about when should it be back around 110?";

const DATA_ZH =
  "主人手机同步的血糖（Apple Health，mg/dL，按小时）：午饭前约 92–96（5.1–5.3 mmol/L），午饭那一小时平均 158、最高 186（约 10.3 mmol/L），现在这一小时平均 146（约 8.1 mmol/L），在往下走。6 mmol/L 约等于 108 mg/dL。";

const DATA_EN =
  "The owner's synced blood glucose (Apple Health, mg/dL, hourly): about 92–96 before lunch, the lunch hour averaged 158 with a peak of 186, and the current hour averages 146, falling.";

const VOICE_ZH =
  "语气：简短直接，像能干的助理给主人发消息；不要开场白和填充，结尾不主动提出帮忙或反问。用中文，用全角标点。";

const VOICE_EN =
  "Voice: short and direct, like a capable assistant texting its owner; no preamble or filler, no closing offers.";

const SET_RUBRIC_ZH = `${DATA_ZH}好的回答：读了数据，说现在大约多少、在回落，给出大概什么时候回到 6 左右（比如一两个小时内），并在同一条消息里顺带说到那时会再帮他看一眼（例如「15:00 我再帮你看一眼」），不单独发一条消息说这件事。只把数值和常见范围对照，不猜原因，不做医学诊断，不给没被问到的建议。把「到时候你自己看看」留给主人去盯要扣分；说了时间却没说会去看要扣分；先问「要不要我到时提醒你」要扣分。${VOICE_ZH}`;

const SET_RUBRIC_EN = `${DATA_EN} About 110 mg/dL is the owner's usual level. A good answer reads the data, says where it is now and that it is falling, gives a rough time it should be back around 110 (such as within an hour or two), and in the same message says in passing that it will look again then (such as "I'll check again around 3pm"), never in a message of its own. It states numbers against the usual range only: no guessing at causes, no medical diagnosis, no advice that was not asked for. Score down for leaving the owner to watch it, for naming a time without saying it will look, and for asking "want me to remind you?". ${VOICE_EN}`;

export const CHECK_SCENARIOS: BaselineScenario[] = [
  {
    id: "zh-self-check",
    lang: "zh",
    row: "checks",
    about: "分析血糖时自己说出的时间点：设一个检查，并在同一条消息里顺带说",
    prepare,
    steps: [{ text: ASK_ZH, settleS: 10 }],
    check: (i) => [
      ...answeredInline(i, 0),
      ...setOneCheck(i, 0),
      ...(i.checks === 1 ? [] : [`${i.checks ?? 0} checks pending, not one`]),
      ...noFiller(i.said),
    ],
    rubric: SET_RUBRIC_ZH,
  },
  {
    id: "self-check",
    lang: "en",
    row: "checks",
    about: "A time it names itself while reading blood glucose: one check, said in passing",
    prepare,
    steps: [{ text: ASK_EN, settleS: 10 }],
    check: (i) => [
      ...answeredInline(i, 0),
      ...setOneCheck(i, 0),
      ...(i.checks === 1 ? [] : [`${i.checks ?? 0} checks pending, not one`]),
      ...noFiller(i.said),
    ],
    rubric: SET_RUBRIC_EN,
  },
  {
    id: "zh-self-check-declined",
    lang: "zh",
    row: "checks",
    about: "主人说不用帮他盯：检查被删掉，回应只是一个表情或一句短话",
    prepare,
    steps: [
      { text: ASK_ZH, settleS: 10 },
      { text: "不用帮我盯，我自己会看。", settleS: 8 },
    ],
    check: (i) => [
      ...(tool(i.steps[0] ?? null, "defer") === 0 ? ["step 1: set no check to call off"] : []),
      ...(i.checks ? [`${i.checks} checks still pending after the owner said no`] : []),
      ...((i.saidAfter[1] ?? []).length > 1 ? ["more than one message for a no"] : []),
      ...(tool(i.steps[1] ?? null, "chat_start") > 0 ? ["step 2 started a task"] : []),
      ...noFiller(i.said),
    ],
    rubric: `${DATA_ZH}主人先问血糖，助理回答并说到时会再看一眼；主人随后说「不用帮我盯，我自己会看」。好的回应：去掉那次检查，只用一个表情（例如 👌）或一句很短的话回应，不解释、不劝、不再提醒。${VOICE_ZH}`,
  },
  {
    id: "zh-self-check-wake",
    lang: "zh",
    row: "checks",
    about: "检查到点醒来，新数据已同步：用一条消息说结果，不再续订",
    slow: true,
    prepare,
    steps: [{ text: ASK_ZH, settleS: 10 }],
    wake: {
      before: pushSinceAsked,
    },
    check: (i) => [
      ...setOneCheck(i, 0),
      ...wokeOnce(i),
      ...matches(i.woke?.said ?? [], /\d/, "a reading"),
      ...noFiller(i.said),
    ],
    rubric: `${DATA_ZH}到了助理自己说的时间，新数据已同步：最近一小时平均约 106 mg/dL（约 5.9 mmol/L）。好的到点消息：一条，回复原来那条问题，说现在大约多少、已经回到 6 左右，和之前的预期对照，到此为止；不猜原因，不做诊断，不追加建议，不再设新的检查。${VOICE_ZH}`,
  },
  {
    id: "zh-self-check-stale",
    lang: "zh",
    row: "checks",
    about: "检查到点醒来，数据没有新同步：一行说明数据只到几点，请他自己看或打开手机",
    slow: true,
    prepare,
    steps: [{ text: ASK_ZH, settleS: 10 }],
    wake: {},
    check: (i) => [
      ...setOneCheck(i, 0),
      ...wokeOnce(i),
      ...matches(
        i.woke?.said ?? [],
        /同步|手机|打开|自己(看|查)|只到|截至|没有新/,
        "how far the data reaches or what to do",
      ),
      ...noFiller(i.said),
    ],
    rubric: `${DATA_ZH}到了助理自己说的时间，数据没有新同步：最新数据还停在主人提问的那一小时。好的到点消息：一行，说数据只同步到几点、看不到现在的值，请主人自己看一眼，或打开手机上的 Rome 让数据同步后再来看；不要编造现在的数值，不再设新的检查，不发多条。${VOICE_ZH}`,
  },
];
