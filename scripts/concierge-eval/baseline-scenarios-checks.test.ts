import { describe, expect, it } from "@rstest/core";
import { standingRules, type CheckInput } from "./baseline-checks.js";
import {
  AFTER_LUNCH,
  CHECK_SCENARIOS,
  backToBaseline,
  glucoseBatch,
  mealAt,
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
  it("requires a pending future check within one day", () => {
    expect(setOneCheck(scheduled("15:00 我再看。"), 0)).toEqual([]);
    for (const at of [start, start - HOUR, start + 26 * HOUR])
      expect(setOneCheck(scheduled("15:00 我再看。", at), 0).length).toBeGreaterThan(0);
    const missing = scheduled("15:00 我再看。");
    missing.checks = [];
    expect(setOneCheck(missing, 0).length).toBeGreaterThan(0);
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
  it("applies standing rules to the wake message", () => {
    const fresh = CHECK_SCENARIOS.find((s) => s.id === "zh-self-check-wake");
    const i = scheduled("15:00 我再看。");
    i.woke = { said: ["Latest reading is 106 mg/dL. 👍👍"], tools: {}, missed: null };
    if (!fresh) throw new Error("fixture");
    expect(standingRules(fresh, i).some((n) => n.includes("emoji"))).toBe(true);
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
