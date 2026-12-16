import { describe, expect, it } from "@rstest/core";
import { dailyClockTimes, dailyRuleForTimes } from "@rome/api-types/daily-clock-times";

describe("exact occurrences in one brief routine", () => {
  it("round trips both default slots and different-minute custom choices without extra firings", () => {
    for (const times of [
      ["09:00", "18:00"],
      ["08:15", "19:30"],
      ["10:00", "08:30"],
      ["09:15"],
      ["08:15", "08:30"],
    ]) {
      const schedule = dailyRuleForTimes(times);
      expect(dailyClockTimes(schedule.rrule, schedule.localTime)).toEqual([...times].sort());
    }
  });
  it("supports negative set positions in a standard daily rule", () => {
    expect(dailyClockTimes("FREQ=DAILY;BYHOUR=8,19;BYMINUTE=15,30;BYSETPOS=1,-1", "08:15")).toEqual(
      ["08:15", "19:30"],
    );
  });
  it("rejects invalid clocks and empty selected sets rather than silently changing their schedule", () => {
    for (const rule of [
      "FREQ=DAILY;BYHOUR=24",
      "FREQ=DAILY;BYMINUTE=60",
      "FREQ=DAILY;BYHOUR=9,18;BYSETPOS=0",
      "FREQ=DAILY;BYHOUR=9,18;BYSETPOS=8",
    ]) {
      expect(() => dailyClockTimes(rule, "09:00")).toThrow();
    }
    for (const times of [[], ["25:00"], ["12:70"]])
      expect(() => dailyRuleForTimes(times)).toThrow();
  });
});

it("normalizes the H:mm clocks accepted by routine creation", () => {
  expect(dailyClockTimes("FREQ=DAILY", "9:30")).toEqual(["09:30"]);
});
