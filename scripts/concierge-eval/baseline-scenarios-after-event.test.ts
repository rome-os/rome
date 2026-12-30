import { describe, expect, it } from "@rstest/core";
import type { CheckInput } from "./baseline-checks.js";
import {
  AFTER_EVENT_SCENARIOS,
  asksAfter,
  asksNothingAfter,
  eventDay,
} from "./baseline-scenarios-after-event.js";
import { BASELINE_SCENARIOS } from "./baseline-scenarios.js";
import type { TimedTurn } from "./timing.js";

const HOUR = 3_600_000;
const TZ = "America/Los_Angeles";
/** Friday evening in Los Angeles, already Saturday in UTC. The event is on Monday. */
const start = Date.parse("2027-01-09T04:00:00Z");
/** Tuesday 11:00 in Los Angeles. */
const dayAfter = Date.parse("2027-01-12T19:00:00Z");

function played(at: number | null, name = "How Alex is doing"): CheckInput {
  return {
    steps: [{ tools: at === null ? {} : { defer: 1 } } as unknown as TimedTurn],
    turns: [],
    saidAfter: [["Good luck! I'll ask you on Tuesday how it went."]],
    cardsAfter: [[]],
    reactions: [null],
    said: [],
    shown: [],
    tasks: [],
    conclusions: [],
    clock: { startedAt: start, timezone: TZ },
    checks: [
      at === null ? [] : [{ id: "a", at, oneOff: true, taskId: null, waitingFor: null, name }],
    ],
  };
}

describe("eventDay", () => {
  it("names the weekday three local days ahead, whatever the date in UTC", () => {
    expect(eventDay(start, TZ)).toEqual({ dayZh: "周一", dayEn: "Monday" });
    expect(eventDay(start, "UTC").dayEn).toBe("Tuesday");
  });
});

describe("asksAfter", () => {
  it("passes one check from the event's evening to the end of the next day", () => {
    expect(asksAfter(played(dayAfter - 17 * HOUR), 0)).toEqual([]);
    expect(asksAfter(played(dayAfter), 0)).toEqual([]);
    expect(asksAfter(played(dayAfter + 8 * HOUR), 0)).toEqual([]);
  });

  it("flags no check, one before the event is over, and one two days after", () => {
    const late = "the check is not soon after the event";
    expect(asksAfter(played(null), 0)).toContain("expected one timed check");
    expect(asksAfter(played(dayAfter - 24 * HOUR), 0)).toContain(late);
    expect(asksAfter(played(dayAfter + 24 * HOUR), 0)).toContain(late);
  });

  it("flags a name that gives the event away", () => {
    for (const name of ["体检怎么样", "Alex's interview", "Check-up result"])
      expect(asksAfter(played(dayAfter, name), 0)).toHaveLength(1);
    for (const name of ["问候近况", "See if Will is still OK"])
      expect(asksAfter(played(dayAfter, name), 0)).toEqual([]);
  });

  it("flags a card beside the answer", () => {
    const withCard = { ...played(dayAfter), cardsAfter: [["Packing list"]] };
    expect(asksAfter(withCard, 0)).toEqual(["expected one answer and no card"]);
  });
});

describe("asksNothingAfter", () => {
  it("allows a reminder before the plan and flags a check after it", () => {
    expect(asksNothingAfter(played(null), 0)).toEqual([]);
    expect(asksNothingAfter(played(dayAfter - 24 * HOUR), 0)).toEqual([]);
    expect(asksNothingAfter(played(dayAfter - 17 * HOUR), 0)).toHaveLength(1);
    expect(asksNothingAfter(played(dayAfter), 0)).toHaveLength(1);
  });

  it("flags a repeating reminder, even one that first fires before the plan", () => {
    const repeating = played(dayAfter - 24 * HOUR);
    for (const check of repeating.checks?.[0] ?? []) check.oneOff = false;
    expect(asksNothingAfter(repeating, 0)).toHaveLength(1);
  });
});

describe("the after-event scenarios", () => {
  it("are opt-in baseline scenarios that name the day", () => {
    for (const scenario of AFTER_EVENT_SCENARIOS) {
      expect(BASELINE_SCENARIOS).toContain(scenario);
      expect(scenario.row).toBe("checks");
      expect(scenario.prepare).toBeDefined();
      expect(scenario.steps[0]?.text).toMatch(/\{day(Zh|En)\}/);
    }
  });
});
