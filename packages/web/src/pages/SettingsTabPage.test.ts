import { describe, expect, it } from "@rstest/core";
import { getUsageTone, shouldShowAiToolUsage } from "@/components/ai-tools-panel";

describe("AI tool usage visibility", () => {
  it("stays hidden when the setting is turned off", () => {
    expect(
      shouldShowAiToolUsage(false, { loggedIn: true, usage: { checkedAt: "", source: "" } }, true),
    ).toBe(false);
  });

  it("shows only for available signed-in tools when enabled", () => {
    expect(shouldShowAiToolUsage(true, { loggedIn: true }, true)).toBe(true);
    expect(shouldShowAiToolUsage(true, { loggedIn: false }, true)).toBe(false);
    expect(shouldShowAiToolUsage(true, { loggedIn: true }, false)).toBe(false);
  });
});

describe("AI tool usage color", () => {
  it.each([
    ["slightly ahead early in the window", 14, 12, "success"],
    ["just under 10 points ahead", 59, 50, "success"],
    ["10 points ahead", 60, 50, "warning"],
    ["far ahead but under 90%", 89, 10, "warning"],
    ["ahead as the window starts", 10, 0, "warning"],
    ["90% used, behind the time", 90, 99, "destructive"],
    ["under 90% with no time known", 89, undefined, "success"],
    ["90% with no time known", 90, undefined, "destructive"],
    ["no usage known", undefined, 50, "muted"],
  ] as const)("%s", (_, usage, time, tone) => {
    expect(getUsageTone(usage, time)).toBe(tone);
  });
});
