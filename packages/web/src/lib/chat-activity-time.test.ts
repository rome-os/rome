import { describe, expect, it } from "@rstest/core";
import { formatChatActivityTime } from "./chat-activity-time";

const now = Date.parse("2026-12-22T20:00:00.000Z");
const say = (value: string | undefined, locale = "en", timeZone = "UTC") =>
  formatChatActivityTime(value, { now, locale, timeZone });

describe("formatChatActivityTime", () => {
  it.each([
    ["2026-12-22T19:59:01.000Z", "now"],
    ["2026-12-22T19:59:00.000Z", "1m"],
    ["2026-12-22T19:00:01.000Z", "59m"],
    ["2026-12-22T19:00:00.000Z", "1h"],
    ["2026-12-21T20:00:01.000Z", "23h"],
    ["2026-12-21T20:00:00.000Z", "1d"],
    ["2026-12-15T20:00:01.000Z", "6d"],
    ["2026-12-15T20:00:00.000Z", "Dec 15"],
    ["2025-12-08T12:00:00.000Z", "Dec 8, 2025"],
  ])("says %s as %s", (value, text) => {
    expect(say(value)).toBe(text);
  });

  it("reads a time ahead of the device's clock as now", () => {
    expect(say("2026-12-22T20:00:30.000Z")).toBe("now");
  });

  it("dates in the given zone", () => {
    expect(say("2026-12-08T02:00:00.000Z", "en", "America/Los_Angeles")).toBe("Dec 7");
  });

  it("speaks the dashboard's language", () => {
    expect(say("2026-12-22T19:58:00.000Z", "zh-CN")).toBe("2分钟");
    expect(say("2026-12-08T12:00:00.000Z", "zh-CN")).toBe("12月8日");
  });

  it("says nothing without a time", () => {
    expect(say(undefined)).toBeNull();
    expect(say("soon")).toBeNull();
  });
});
