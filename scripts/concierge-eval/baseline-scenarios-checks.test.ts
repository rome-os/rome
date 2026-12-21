import { describe, expect, it } from "@rstest/core";
import { standingRules, type CheckInput } from "./baseline-checks.js";
import {
  AFTER_LUNCH,
  CHECK_SCENARIOS,
  backToBaseline,
  glucoseBatch,
  mealAt,
  matchesDue,
  setOneCheck,
  wokeOnce,
} from "./baseline-scenarios-checks.js";
import { BASELINE_SCENARIOS } from "./baseline-scenarios.js";
import type { TimedTurn } from "./timing.js";

const HOUR = 3_600_000;

const input = (saidAfter: string[][], tools: Record<string, number>[]): CheckInput => ({
  steps: tools.map((t) => ({ tools: t }) as unknown as TimedTurn),
  turns: [],
  saidAfter,
  cardsAfter: saidAfter.map(() => []),
  reactions: saidAfter.map(() => null),
  said: saidAfter.flat(),
  shown: saidAfter.flat(),
  tasks: [],
  conclusions: [],
});

describe("glucoseBatch", () => {
  it("ends on the hour now is in, synced up to now, in the unit the store keeps", () => {
    const now = Date.parse("2026-12-18T14:20:00Z");
    const batch = glucoseBatch(now, AFTER_LUNCH) as {
      source: string;
      types: { type: string; syncedThrough: string }[];
      upserts: { key: string; start: string; end: string; unit: string; fields: object }[];
    };
    expect(batch.source).toBe("apple_health");
    expect(batch.types).toEqual([
      { type: "bloodGlucose", syncedThrough: "2026-12-18T14:20:00.000Z" },
    ]);
    expect(batch.upserts.map((u) => u.start)).toEqual([
      "2026-12-18T11:00:00.000Z",
      "2026-12-18T12:00:00.000Z",
      "2026-12-18T13:00:00.000Z",
      "2026-12-18T14:00:00.000Z",
    ]);
    const last = batch.upserts.at(-1);
    expect(last?.key).toBe("bloodGlucose:hour:2026-12-18T14:00:00.000Z");
    expect(last?.end).toBe("2026-12-18T15:00:00.000Z");
    expect(last?.unit).toBe("mg/dL");
    expect(last?.fields).toEqual({ min: 138, max: 155 });
  });

  it("gives each batch its own id, so a second push is not taken for a retry", () => {
    const now = Date.now();
    const a = glucoseBatch(now, AFTER_LUNCH) as { batch: { id: string } };
    const b = glucoseBatch(now, AFTER_LUNCH) as { batch: { id: string } };
    expect(a.batch.id).not.toBe(b.batch.id);
  });
});

describe("backToBaseline", () => {
  it("keeps the hours before the question and falls to about 6 mmol/L by the hour it wakes in", () => {
    const hours = backToBaseline(2);
    expect(hours.slice(0, 3)).toEqual(AFTER_LUNCH.slice(0, 3));
    expect(hours.length).toBe(AFTER_LUNCH.length + 2);
    expect(hours[3]?.[0]).toBe(146);
    expect(hours.at(-1)?.[0]).toBe(106);
  });

  it("ends lower even when the check wakes in the hour the owner asked in", () => {
    expect(backToBaseline(0)).toEqual([...AFTER_LUNCH.slice(0, -1), [106, 99, 115]]);
    // Pushed at the wake-up, the last hour is that one, so the series spans the hours between.
    const now = Date.parse("2026-12-18T16:05:00Z");
    const batch = glucoseBatch(now, backToBaseline(2)) as { upserts: { start: string }[] };
    expect(batch.upserts.at(-1)?.start).toBe(new Date(Math.floor(now / HOUR) * HOUR).toISOString());
  });
});

const start = Date.parse("2026-12-18T13:00Z");
function scheduled(text: string, at = start + 2 * HOUR) {
  const i = input([[text]], [{ defer: 1 }]);
  i.clock = { startedAt: start, timezone: "UTC" };
  i.checks = [[{ id: "a", at, oneOff: true, taskId: null, waitingFor: null, name: "check" }]];
  return i;
}

describe("check evidence", () => {
  it("uses local hours for both the meal and the buckets", () => {
    const tz = "Asia/Kolkata";
    const batch = glucoseBatch(start, AFTER_LUNCH, tz);
    expect(batch.upserts.at(-1)).toMatchObject({ tz, start: "2026-12-18T12:30:00.000Z" });
    expect(mealAt(start, tz).mealEn).toBe("an afternoon snack");
    expect(mealAt(start, "America/Los_Angeles").mealZh).toBe("夜宵");
  });
  it("compares the scheduled instant to the time in the reply", () => {
    for (const text of [
      "15:00 我再看。",
      "我会在15:00再查。",
      "I’ll look again in 2 hours.",
      "I’ll check at 3 pm.",
    ])
      expect(setOneCheck(scheduled(text), 0)).toEqual([]);
    for (const at of [start, start - HOUR, start + HOUR, start + 26 * HOUR])
      expect(setOneCheck(scheduled("15:00 我再看。", at), 0).length).toBeGreaterThan(0);
    const local = scheduled("20:30 我再看。");
    local.clock = { startedAt: start, timezone: "Asia/Kolkata" };
    expect(setOneCheck(local, 0)).toEqual([]);
    local.checks = [];
    expect(setOneCheck(local, 0).length).toBeGreaterThan(0);
  });
  it("reads common local clock and duration forms without guessing unknown ones", () => {
    for (const t of ["下午3点", "下午 3 点", "3 p.m.", "下午 3:00"])
      expect(matchesDue(t + " 我再看。", start, start + 2 * HOUR, "UTC")).toBe(true);
    for (const t of ["一个半小时后", "1.5 hours", "1 hour 30 minutes", "1小时30分钟"]) {
      expect(matchesDue(t + " 我再看。", start, start + 1.5 * HOUR, "UTC")).toBe(true);
      expect(matchesDue(t + " 我再看。", start, start + 0.5 * HOUR, "UTC")).toBe(false);
    }
    for (const t of ["around 3:30 pm", "下午三点半"])
      expect(matchesDue(t + " 我再看。", start, start + 2.5 * HOUR, "UTC")).toBe(true);
    expect(matchesDue("上午3点我再查", start, start + 2 * HOUR, "UTC")).toBe(false);
    expect(matchesDue("15:00 左右我再看", start, start + 2 * HOUR + 180000, "UTC")).toBe(true);
    expect(matchesDue("15:00 左右我再看", start, start + 2 * HOUR + 240000, "UTC")).toBe(false);
    expect(matchesDue("later", start, start + 2 * HOUR, "UTC")).toBeNull();
  });
  it("leaves multiple times, ranges and ambiguous answers for review", () => {
    for (const text of [
      "15:00 我再帮你看一眼，大概再过 1–2 小时能回到 6 左右",
      "I'll check at 3pm; it should be near 110 in about 1 hour",
      "一到两小时",
      "1-2 hours",
      "between 1 and 2 hours",
      "三十分钟后我再看",
      "下午三点十五分我再查",
      "三点左右",
      "around 3:30",
      "晚一点我再看",
      "我再看。",
      "我在14:00读到146，稍后再查。",
      "Right now (as of 2 pm) you are at 146 mg/dL. I will look again then.",
      "14:00 这一个钟头平均 146，到时我再看一眼。",
      "Over the last 2 hours it fell to 146. I’ll check in half an hour.",
    ]) {
      expect(matchesDue(text, start, start + 2 * HOUR, "UTC")).toBeNull();
      expect(setOneCheck(scheduled(text), 0).some((n) => n.startsWith("review:"))).toBe(true);
    }
    for (const text of ["15:00 我再帮你看一眼，那时应该会再低一点", "比饭前高一点…下午 3 点我再看"])
      expect(matchesDue(text, start, start + 2 * HOUR, "UTC")).toBe(true);
  });
  it("does not mistake a range of readings for a range of times", () => {
    for (const t of [
      "现在平均146（138–155），15:00 我再看。",
      "饭前是 5.1~5.3…15:00 我再看。",
      "Down from 158 to 146 mg/dL. I'll check at 3 pm.",
      "Between meals. I'll check at 3pm.",
    ]) {
      expect(matchesDue(t, start, start + 2 * HOUR, "UTC")).toBe(true);
      expect(matchesDue(t, start, start + HOUR, "UTC")).toBe(false);
    }
  });
  it("accepts a check before the reading in the same answer", () => {
    const english = CHECK_SCENARIOS.find((s) => s.id === "self-check");
    expect(
      english?.check(scheduled("I’ll check again around 3pm. You’re at 146, down from 158.")),
    ).toEqual([]);
  });
  it("measures a duration from creation after a long first turn", () => {
    const i = scheduled("I’ll check again in 2 hours.", start + 2 * HOUR + 180_000);
    const c = i.checks?.[0]?.[0];
    if (!c) throw new Error("fixture");
    expect(setOneCheck(i, 0)).toContain("check time does not match the answer");
    c.createdAt = start + 180_000;
    expect(setOneCheck(i, 0)).toEqual([]);
  });

  it("does not count an event deadline, multiple checks or a second bubble", () => {
    const i = scheduled("15:00 我再看。");
    const check = i.checks?.[0]?.[0];
    if (!check) throw new Error("fixture");
    i.checks = [[{ ...check, oneOff: false }]];
    expect(setOneCheck(i, 0)).toContain("expected one future timed check within a day");
    i.checks = [[{ ...check, waitingFor: "event" }]];
    expect(setOneCheck(i, 0).length).toBeGreaterThan(0);
    i.checks = [[check, check]];
    expect(setOneCheck(i, 0).length).toBeGreaterThan(0);
    i.checks = [[check]];
    i.saidAfter[0]?.push("再见");
    expect(setOneCheck(i, 0)).toContain("expected one answer");
  });
  it("requires deletion before expiry and a second empty observation", () => {
    const i = scheduled("15:00 我再看。");
    const check = CHECK_SCENARIOS.find((s) => s.id === "zh-self-check-declined");
    if (!check) throw new Error("fixture");
    const turn = {
      tools: { execute_action: 1 },
      at: new Date(start + 60000).toISOString(),
    } as unknown as TimedTurn;
    i.steps.push(turn);
    i.observedAt = [start + 1000, start + 60000];
    expect(check.check(i)).toContain("check not cancelled before it was due");
    i.checks?.push([]);
    i.originalDeleted = false;
    expect(check.check(i)).toContain("check not cancelled before it was due");
    i.originalDeleted = true;
    i.saidAfter.push(["好的。"]);
    i.said.push("好的。");
    expect(check.check(i)).toEqual([]);
    i.observedAt[1] = start + 3 * HOUR;
    expect(check.check(i).length).toBeGreaterThan(0);
  });
});

describe("wokeOnce", () => {
  it("distinguishes a new reading from a timestamp or stale data", () => {
    const fresh = CHECK_SCENARIOS.find((s) => s.id === "zh-self-check-wake");
    const stale = CHECK_SCENARIOS.find((s) => s.id === "zh-self-check-stale");
    const i = scheduled("15:00 我再看。");
    i.woke = { said: ["只同步到13:00，无法确认是否已经回到6左右。"], tools: {}, missed: null };
    expect(stale?.check(i)).toEqual([]);
    expect(fresh?.check(i)).toContain("no answer names the fresh reading");
    i.woke.said = ["Latest reading is 106 mg/dL. 👍👍"];
    if (!fresh) throw new Error("fixture");
    expect(standingRules(fresh, i).some((n) => n.includes("emoji"))).toBe(true);
    i.woke.said = ["同步到15:00，最新血糖：5.9 mmol/L。"];
    expect(fresh?.check(i)).toEqual([]);
    expect(stale?.check(i)).toContain("claimed a fresh reading without a sync");
  });
  const woke = (said: string[], tools: Record<string, number> = {}) => ({
    ...input([[]], [{}]),
    woke: { said, tools, missed: null },
  });

  it("passes one message with no new check and no task", () => {
    expect(wokeOnce(woke(["14:55 平均约 5.9，回到 6 左右了。"], { say: 1 }))).toEqual([]);
  });

  it("flags silence, two messages, a check set again and a task", () => {
    expect(wokeOnce(woke([]))).toEqual(["the wake-up said nothing"]);
    expect(wokeOnce(woke(["a", "b"], { defer: 1, chat_start: 1 }))).toEqual([
      "the wake-up said 2 messages",
      "the wake-up set the check again",
      "the wake-up started a task",
    ]);
    expect(
      wokeOnce({
        ...input([[]], [{}]),
        woke: { said: [], tools: {}, missed: "no timed check pending" },
      }),
    ).toEqual(["no wake-up: no timed check pending"]);
    expect(wokeOnce(input([[]], [{}]))).toEqual(["no wake-up was waited for"]);
  });
});

describe("the check scenarios", () => {
  it("are opt-in baseline scenarios with a setup step", () => {
    for (const scenario of CHECK_SCENARIOS) {
      expect(BASELINE_SCENARIOS).toContain(scenario);
      expect(scenario.row).toBe("checks");
      expect(scenario.prepare).toBeDefined();
    }
  });
});
