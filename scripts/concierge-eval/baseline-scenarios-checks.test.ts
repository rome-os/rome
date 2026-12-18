import { describe, expect, it } from "@rstest/core";
import type { CheckInput } from "./baseline-checks.js";
import {
  AFTER_LUNCH,
  CHECK_SCENARIOS,
  backToBaseline,
  glucoseBatch,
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
    expect(backToBaseline(0).at(-1)?.[0]).toBe(106);
    // Pushed at the wake-up, the last hour is that one, so the series spans the hours between.
    const now = Date.parse("2026-12-18T16:05:00Z");
    const batch = glucoseBatch(now, backToBaseline(2)) as { upserts: { start: string }[] };
    expect(batch.upserts.at(-1)?.start).toBe(new Date(Math.floor(now / HOUR) * HOUR).toISOString());
  });
});

describe("setOneCheck", () => {
  it("passes one answer that names a time and sets one check", () => {
    expect(
      setOneCheck(
        input(
          [["现在约 8.1，在往下走，估计 15:00 前后回到 6 上下，到时我再帮你看一眼。"]],
          [{ defer: 1 }],
        ),
        0,
      ),
    ).toEqual([]);
    expect(
      setOneCheck(
        input(
          [["Should be back around 110 within 2 hours; I'll look again then."]],
          [{ defer: 1 }],
        ),
        0,
      ),
    ).toEqual([]);
  });

  it("flags a time named with no check, a second check and a second message", () => {
    expect(setOneCheck(input([["一个半小时左右能回到 6。"]], [{}]), 0)).toEqual([
      "step 1: set no check for the time it named",
    ]);
    expect(setOneCheck(input([["15:00 我再看。", "另外记得喝水。"]], [{ defer: 2 }]), 0)).toEqual([
      "step 1: set 2 checks for one question",
      "step 1: 2 messages, not one",
    ]);
    expect(setOneCheck(input([["在回落，挺好。"]], [{}]), 0)).toEqual([
      "step 1: named no time",
      "step 1: set no check for the time it named",
    ]);
  });
});

describe("wokeOnce", () => {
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
  it("are baseline scenarios of the checks row, and only those that wait for a wake-up are slow", () => {
    for (const scenario of CHECK_SCENARIOS) {
      expect(BASELINE_SCENARIOS).toContain(scenario);
      expect(scenario.row).toBe("checks");
      expect(Boolean(scenario.slow)).toBe(Boolean(scenario.wake));
      expect(scenario.prepare).toBeDefined();
    }
  });
});
