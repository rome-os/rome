import { afterEach, describe, expect, it, rs } from "@rstest/core";
import {
  describeEvent,
  describeOutcome,
  describeSchedule,
  describeTrigger,
  routineDisplayName,
  type ScheduleTrigger,
} from "./routine-language";

/** Pin the "browser" timezone that `tzDiffersFromBrowser` reads, without
 * disturbing the formatting `Intl.DateTimeFormat(locale, opts)` calls (which
 * pass arguments). Only the arg-less `Intl.DateTimeFormat()` is overridden. */
function mockBrowserTz(tz: string) {
  const Real = Intl.DateTimeFormat;
  rs.spyOn(Intl, "DateTimeFormat").mockImplementation(((...args: unknown[]) => {
    const inst = new (Real as unknown as new (...a: unknown[]) => Intl.DateTimeFormat)(...args);
    if (args.length === 0) {
      return {
        ...inst,
        resolvedOptions: () => ({ ...inst.resolvedOptions(), timeZone: tz }),
      } as unknown as Intl.DateTimeFormat;
    }
    return inst;
  }) as unknown as typeof Intl.DateTimeFormat);
}

const daily = (extra: Partial<ScheduleTrigger>): ScheduleTrigger => ({
  type: "schedule",
  tzid: "Asia/Tokyo",
  localTime: "09:00",
  tzMode: "floating",
  rrule: "FREQ=DAILY",
  ...extra,
});

describe("describeSchedule timezone suffix", () => {
  afterEach(() => rs.restoreAllMocks());

  it("omits the tz suffix for a floating schedule even when tzid differs from the browser", () => {
    mockBrowserTz("UTC");
    const sentence = describeSchedule(daily({ tzMode: "floating" }));
    expect(sentence).toBe("Every day at 9:00 AM");
    expect(sentence).not.toContain("Asia/Tokyo");
  });

  it("keeps the tz suffix for a fixed schedule pinned to a different zone", () => {
    mockBrowserTz("UTC");
    expect(describeSchedule(daily({ tzMode: "fixed" }))).toBe("Every day at 9:00 AM (Asia/Tokyo)");
  });

  it("omits the suffix for a fixed schedule already in the browser's zone", () => {
    mockBrowserTz("Asia/Tokyo");
    expect(describeSchedule(daily({ tzMode: "fixed" }))).toBe("Every day at 9:00 AM");
  });
});

describe("describeOutcome artifact ids", () => {
  it("humanizes only the local action name", () => {
    expect(describeOutcome({ actionName: "dream:review_skill", args: {} })).toBe("review skill");
  });

  it("applies known action wording to canonical ids", () => {
    expect(describeOutcome({ actionName: "system:summon", args: {} })).toBe(
      "spin up an agent to help",
    );
  });

  it("names the service of a connected service's tool", () => {
    const args = { path: "/shop.json" };
    expect(describeOutcome({ actionName: "shopify:call", service: "shopify", args })).toBe(
      "call shopify",
    );
    expect(
      routineDisplayName({
        name: "shopify:call",
        actionName: "shopify:call",
        args,
        service: "shopify",
      }),
    ).toBe("Call shopify");
  });
});

describe("describeEvent", () => {
  it("names the event from its raw type, whatever its first letter", () => {
    expect(describeEvent({ type: "event-bus", eventName: "user.created" })).toBe(
      "the user created event happens",
    );
    expect(
      describeEvent({ type: "event-bus", eventName: "provider:event:github.pull_request" }),
    ).toBe("the github pull request event happens");
    expect(
      describeEvent({ type: "event-bus", eventName: "gmail.new_message", account: "yu@acme.com" }),
    ).toBe("the gmail new message event happens in yu@acme.com");
  });
});

describe("describeTrigger for a one-shot event wait", () => {
  it("says it fires the next time, not whenever", () => {
    expect(describeTrigger({ type: "event-bus", eventName: "ci.done", once: true })).toBe(
      "The next time the ci done event happens",
    );
    expect(describeTrigger({ type: "event-bus", eventName: "ci.done" })).toBe(
      "Whenever the ci done event happens",
    );
  });
});

it("describes both exact daily occurrences of one brief task", () => {
  expect(
    describeSchedule({
      type: "schedule",
      tzMode: "floating",
      tzid: "UTC",
      localTime: "09:00",
      rrule: "FREQ=DAILY;BYHOUR=9,18",
    }),
  ).toBe("Every day at 9:00 AM and 6:00 PM");
  expect(
    describeSchedule({
      type: "schedule",
      tzMode: "floating",
      tzid: "UTC",
      localTime: "08:15",
      rrule: "FREQ=DAILY;BYHOUR=8,19;BYMINUTE=15,30;BYSETPOS=1,4",
    }),
  ).toBe("Every day at 8:15 AM and 7:30 PM");
});
