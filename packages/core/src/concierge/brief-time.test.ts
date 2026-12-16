import { describe, expect, it } from "@rstest/core";
import { localBriefContext } from "./brief-time.js";

describe("brief local dates and daylight window", () => {
  it("uses the owner's local date, never the server's UTC date", () => {
    const context = localBriefContext(
      "guardian",
      "evening",
      "America/Los_Angeles",
      Date.parse("2026-12-16T02:00:00Z"),
    );
    expect(context.localDate).toBe("2026-12-15");
    expect(new Date(context.daylightStart).toISOString()).toBe("2026-12-15T17:00:00.000Z");
  });
  it("keeps local 09:00 through both DST changes", () => {
    const spring = localBriefContext(
      "guardian",
      "morning",
      "America/Los_Angeles",
      Date.parse("2026-03-08T20:00:00Z"),
    );
    const autumn = localBriefContext(
      "guardian",
      "morning",
      "America/Los_Angeles",
      Date.parse("2026-11-01T20:00:00Z"),
    );
    expect(new Date(spring.daylightStart).toISOString()).toBe("2026-03-08T16:00:00.000Z");
    expect(new Date(autumn.daylightStart).toISOString()).toBe("2026-11-01T17:00:00.000Z");
  });
  it("keeps a quiet-hours-delayed slot on its intended local day", () => {
    const held = localBriefContext(
      "guardian",
      "evening",
      "America/Los_Angeles",
      Date.parse("2026-12-16T16:00:00Z"),
      "2026-12-15",
    );
    expect(held.localDate).toBe("2026-12-15");
  });
});

it("refuses impossible calendar dates instead of rolling them into another day", () => {
  for (const date of ["2026-02-30", "2026-99-99", "2026-12-32"])
    expect(() =>
      localBriefContext("guardian", "evening", "America/Los_Angeles", Date.now(), date),
    ).toThrow();
});
