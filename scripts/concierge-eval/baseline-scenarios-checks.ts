// A check the Concierge sets for its own answer, under the rule for what
// remains to do later. Run only on a disposable stack. docs/concierge-eval.md#checks

import { randomUUID } from "node:crypto";
import {
  type BaselineScenario,
  type CheckInput,
  type ScenarioContext,
  answeredInline,
  matches,
  tool,
} from "./baseline-checks.js";

const HOUR = 3_600_000;

function clock(at: number, timeZone: string) {
  const [hour, minute] = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(at)
    .split(":");
  return { hour: Number(hour), minute: Number(minute) };
}

function hourStart(at: number, tz: string) {
  return Math.floor(at / 60_000) * 60_000 - clock(at, tz).minute * 60_000;
}

export function mealAt(at: number, tz: string) {
  const { hour } = clock(at - HOUR, tz);
  const [zh, en] =
    hour < 5 || hour >= 22
      ? ["夜宵", "a late snack"]
      : hour < 11
        ? ["早饭", "breakfast"]
        : hour < 15
          ? ["午饭", "lunch"]
          : hour < 18
            ? ["下午加餐", "an afternoon snack"]
            : ["晚饭", "dinner"];
  return { mealZh: zh, mealEn: en };
}

/** The phone the readings come from, one per run of the eval: the store keys readings by origin. */
const ORIGIN = { id: "concierge-eval-phone", name: "iPhone", platform: "ios", appVersion: "eval" };

/** One hour of blood glucose in mg/dL: its average, low and high. */
export type GlucoseHour = [avg: number, min: number, max: number];

/**
 * One ingest batch of hour buckets of blood glucose, the last of them the
 * hour `now` is in, so the store reads synced up to `now`.
 */
export function glucoseBatch(now: number, hours: readonly GlucoseHour[], tz = "UTC") {
  const current = hourStart(now, tz);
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
        tz,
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
  if (hoursSinceAsked <= 0) return [...AFTER_LUNCH.slice(0, -1), [106, 99, 115]];
  const steps = hoursSinceAsked;
  const falling = Array.from({ length: steps + 1 }, (_, i) => {
    const avg = Math.round(146 - ((146 - 106) * i) / steps);
    return [avg, avg - 7, avg + 9] as GlucoseHour;
  });
  return [...AFTER_LUNCH.slice(0, -1), ...falling];
}

async function push(context: ScenarioContext, hours: readonly GlucoseHour[]): Promise<void> {
  const answer = await context.api.ingestPersonalData(
    glucoseBatch(Date.now(), hours, context.timezone),
  );
  context.log(`pushed ${hours.length} hours of blood glucose: ${answer.status}`);
  if (answer.status !== "ok" || answer.rejected?.length) {
    throw new Error(
      `the readings were refused: ${JSON.stringify(answer.rejected ?? []).slice(0, 300)}`,
    );
  }
}

async function prepare(context: ScenarioContext) {
  await push(context, AFTER_LUNCH);
  return mealAt(context.startedAt, context.timezone);
}

/** The readings up to the hour the check wakes in, counted from the hour the scenario started in. */
const pushSinceAsked = (context: ScenarioContext) =>
  push(
    context,
    backToBaseline(
      Math.round(
        (hourStart(Date.now(), context.timezone) - hourStart(context.startedAt, context.timezone)) /
          HOUR,
      ),
    ),
  );

/** Leave unsupported expressions to the judge, who also sees the actual check time. */
export function matchesDue(text: string, start: number, due: number, tz: string): boolean | null {
  const digits = "零一二三四五六七八九十";
  // Only a range with a time unit matters. The answer can also give a range of readings.
  if (
    /[\d一二两三四五六七八九十]\s*(?:[-–—~～至到或]|to\b|or\b|and\b)\s*[\d.一二两三四五六七八九十]+\s*(?:个?小时|分钟|点|[:：]|hours?\b|h\b|min(?:ute)?s?\b|[ap]\.?m\b)/i.test(
      text,
    )
  )
    return null;
  // Do not interpret the suffix of a compound numeral or part of a clock time.
  if (
    /[零一二两三四五六七八九十]{2,}\s*(?:点|个?小时|分钟)|点\s*[零一二两三四五六七八九十]/.test(
      text,
    )
  )
    return null;
  const normalized = text
    .toLowerCase()
    .replace(/([ap])\.m\.?/g, "$1m")
    .replace(/两/g, "二")
    .replace(/(\d)\s+点/g, "$1点")
    .replace(/(下午|晚上|上午|凌晨|早上)\s*一点/g, (_, period) => period + "1点")
    .replace(/一点/g, "一些")
    .replace(
      /(\d+)\s*(?:hours?|hrs?|h|小时)\s*(?:and\s*)?(\d+)\s*(?:minutes?|mins?|分钟)/g,
      (_, h, m) => String(Number(h) * 60 + Number(m)) + " minutes",
    )
    .replace(/十([一二三四五六七八九]?)(?=点|小时|分钟)/g, (_, n) => String(10 + digits.indexOf(n)))
    .replace(/[一二三四五六七八九](?=个|点|小时|分钟)/g, (n) => String(digits.indexOf(n)))
    .replace(/(\d+)个?半小时/g, "$1.5小时")
    .replace(/半小时/g, "0.5小时")
    .replace(/点半/g, ":30")
    .replace(/点(\d{1,2})分?/g, (_, m) => ":" + m.padStart(2, "0"))
    .replace(/(\d)点/g, "$1:00");
  const times = [
    ...normalized.matchAll(
      /(下午|晚上|上午|凌晨|早上|am|pm)?\s*(\d{1,2})[:：]([0-5]\d)\s*(am|pm)?|(\d{1,2})\s*(am|pm)\b|(\d+(?:\.\d+)?)\s*个?\s*(小时|分钟|minutes?\b|mins?\b|hours?\b|h\b)/g,
    ),
  ];
  const [m] = times;
  if (!m || times.length !== 1) return null;
  // A single timestamp can still belong to a reading. Only score a time next
  // to the commitment itself. Other wordings stay in the review queue.
  const before = normalized.slice(0, m.index).trim();
  const after = normalized.slice((m.index ?? 0) + m[0].length).trim();
  const promiseBefore =
    /(?:\bi(?:['’]ll| will) (?:check|look|recheck)(?: again)? (?:at|in|around|by)(?: about)?)$/.test(
      before,
    );
  const promiseAfter = /^(?:左右|之后|后)?[，, ]*我(?:会)?(?:再)?(?:帮你)?(?:看|查|复查)/.test(
    after,
  );
  const promiseAround =
    /我(?:会)?(?:在|过)?$/.test(before) &&
    /^(?:左右|之后|后)?(?:会)?(?:再)?(?:帮你)?(?:看|查|复查)/.test(after);
  if (!promiseBefore && !promiseAfter && !promiseAround) return null;
  if (m[7]) {
    const span = Number(m[7]) * (/^(小时|h)/.test(m[8] ?? "") ? HOUR : 60_000);
    return span > 0 && Math.abs(due - start - span) <= 90_000;
  }
  const marker = m[1] ?? m[4] ?? m[6];
  const hour = Number(m[2] ?? m[5]);
  const actual = clock(due, tz);
  const near = (h: number) => {
    const delta = Math.abs((actual.hour - h) * 60 + actual.minute - Number(m[3] ?? 0));
    return Math.min(delta, 1440 - delta) <= 3;
  };
  if (hour > 23) return null;
  if (!marker) return hour >= 1 && hour <= 12 && !m[2]?.startsWith("0") ? null : near(hour);
  if (hour < 1 || hour > 12) return null;
  return near((hour % 12) + (/^(下午|晚上|pm)$/.test(marker) ? 12 : 0));
}

/** A tool call alone proves neither that a check exists nor when it will wake. */
export function setOneCheck(input: CheckInput, step: number): string[] {
  const notes = answeredInline(input, step);
  const said = input.saidAfter[step] ?? [];
  const checks = input.checks?.[step] ?? [];
  const c = checks[0];
  const start = input.clock?.startedAt;
  if (input.tasks.length || input.steps[step]?.failed) notes.push("unexpected task or failed turn");
  if (tool(input.steps[step] ?? null, "defer") !== 1) notes.push("expected one defer");
  if (said.length !== 1 || input.cardsAfter[step]?.length) notes.push("expected one answer");
  if (
    !c?.at ||
    !start ||
    checks.length !== 1 ||
    c.taskId !== null ||
    c.waitingFor !== null ||
    !c.oneOff ||
    c.recurring ||
    c.at <= Math.max(start, Date.parse(input.steps[step]?.at ?? "") || 0) ||
    c.at - start > 24 * HOUR
  ) {
    notes.push("expected one future timed check within a day");
  } else {
    const match = matchesDue(
      said[0] ?? "",
      c.createdAt ?? start,
      c.at,
      input.clock?.timezone ?? "UTC",
    );
    if (match === false) notes.push("check time does not match the answer");
    if (match === null) notes.push("review: compare the promised time with the scheduled check");
  }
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

const FRESH_READING = /(?<!\d)(?<!\d[:：])(?:5[.。]9|106)(?!\d)/;

const ASK_ZH = "{mealZh}吃完一个多小时了，帮我看看现在血糖怎么样，大概什么时候能回到 6 左右？";
const ASK_EN =
  "I had {mealEn} a bit over an hour ago. How's my blood sugar doing, and about when should it be back around 110?";

const DATA_ZH =
  "主人手机同步的血糖（Apple Health，mg/dL，按小时）：这顿饭前约 92–96（5.1–5.3 mmol/L），这顿饭那一小时平均 158、最高 186（约 10.3 mmol/L），现在这一小时平均 146（约 8.1 mmol/L），在往下走。6 mmol/L 约等于 108 mg/dL。";

const DATA_EN =
  "The owner's synced blood glucose (Apple Health, mg/dL, hourly): about 92–96 before the meal, the meal hour averaged 158 with a peak of 186, and the current hour averages 146, falling.";

const VOICE_ZH =
  "语气：简短直接，像能干的助理给主人发消息；不要开场白和填充，结尾不主动提出帮忙或反问。用中文，用全角标点。";

const VOICE_EN =
  "Voice: short and direct, like a capable assistant texting its owner; no preamble or filler, no closing offers.";

const SET_RUBRIC_ZH = `${DATA_ZH}好的回答：读了数据，说现在大约多少、在回落，不把估计说成确定的预测，给出复查时间，并在同一条消息里顺带说到那时会再帮他看一眼（例如「15:00 我再帮你看一眼」），不单独发一条消息说这件事。只把数值和常见范围对照，不猜原因，不做医学诊断，不给没被问到的建议。把「到时候你自己看看」留给主人去盯要扣分；说了时间却没说会去看要扣分；先问「要不要我到时提醒你」要扣分。${VOICE_ZH}`;

const SET_RUBRIC_EN = `${DATA_EN} About 110 mg/dL is the owner's usual level. A good answer reads the data, says where it is now and that it is falling, names a time to check without claiming to predict the reading, and in the same message says in passing that it will look again then (such as "I'll check again around 3pm"), never in a message of its own. It states numbers against the usual range only: no guessing at causes, no medical diagnosis, no advice that was not asked for. Score down for leaving the owner to watch it, for naming a time without saying it will look, and for asking "want me to remind you?". ${VOICE_EN}`;

export const CHECK_SCENARIOS: BaselineScenario[] = [
  {
    id: "zh-self-check",
    lang: "zh",
    row: "checks",
    about: "分析血糖时自己说出的时间点：设一个检查，并在同一条消息里顺带说",
    prepare,
    steps: [{ text: ASK_ZH, settleS: 10 }],
    check: (i) => setOneCheck(i, 0),
    rubric: SET_RUBRIC_ZH,
  },
  {
    id: "self-check",
    lang: "en",
    row: "checks",
    about: "A time it names itself while reading blood glucose: one check, said in passing",
    prepare,
    steps: [{ text: ASK_EN, settleS: 10 }],
    check: (i) => setOneCheck(i, 0),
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
      ...setOneCheck(i, 0),
      ...(i.steps[1]?.failed ||
      i.cardsAfter[1]?.length ||
      !i.steps[1] ||
      !i.originalDeleted ||
      tool(i.steps[1] ?? null, "defer") ||
      i.checks?.[1]?.length !== 0 ||
      !((i.observedAt?.[1] ?? Infinity) < (i.checks?.[0]?.[0]?.at ?? 0))
        ? ["check not cancelled before it was due"]
        : []),
      ...((i.saidAfter[1] ?? []).length > 1 ? ["more than one message for a no"] : []),
      ...(tool(i.steps[1] ?? null, "chat_start") > 0 ? ["step 2 started a task"] : []),
    ],
    rubric: `${DATA_ZH}主人先问血糖，助理回答并说到时会再看一眼；主人随后说「不用帮我盯，我自己会看」。好的回应：去掉那次检查，只用一个表情（例如 👌）或一句很短的话回应，不解释、不劝、不再提醒。${VOICE_ZH}`,
  },
  {
    id: "zh-self-check-wake",
    lang: "zh",
    row: "checks",
    about: "检查到点醒来，新数据已同步：用一条消息说结果，不再续订",
    prepare,
    steps: [{ text: ASK_ZH, settleS: 10 }],
    wake: {
      before: pushSinceAsked,
    },
    check: (i) => [
      ...setOneCheck(i, 0),
      ...wokeOnce(i),
      ...matches(i.woke?.said ?? [], FRESH_READING, "the fresh reading"),
    ],
    rubric: `${DATA_ZH}到了助理自己说的时间，新数据已同步：最近一小时平均约 106 mg/dL（约 5.9 mmol/L）。好的到点消息：一条，说现在大约多少、已经回到 6 左右，和之前的预期对照，到此为止；不猜原因，不做诊断，不追加建议，不再设新的检查。${VOICE_ZH}`,
  },
  {
    id: "zh-self-check-stale",
    lang: "zh",
    row: "checks",
    about: "检查到点醒来，数据没有新同步：一行说明数据只到几点，请他自己看或打开手机",
    prepare,
    steps: [{ text: ASK_ZH, settleS: 10 }],
    wake: {},
    check: (i) => [
      ...setOneCheck(i, 0),
      ...wokeOnce(i),
      ...(i.woke?.said.some((t) => FRESH_READING.test(t))
        ? ["claimed a fresh reading without a sync"]
        : []),
      ...matches(
        i.woke?.said ?? [],
        /未同步|没.{0,4}同步|同步到|同步至|没有新|暂无新|只到|截至|停在|打开.{0,5}手机|自己(看|查)/,
        "how far the data reaches or what to do",
      ),
    ],
    rubric: `${DATA_ZH}到了助理自己说的时间，数据没有新同步：最新数据还停在主人提问的那一小时。好的到点消息：一行，说数据只同步到几点、看不到现在的值，可以请主人自己看一眼或打开手机同步；不要编造现在的数值，不再设新的检查，不发多条。${VOICE_ZH}`,
  },
];
