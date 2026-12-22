import { describe, expect, it } from "@rstest/core";
import { GmailUsage, gmailUnits } from "./usage.js";

describe("Gmail usage", () => {
  it("costs a message three times as much in full, which is what Gmail reads by default", () => {
    const message = "/gmail/v1/users/me/messages/a1";
    expect(gmailUnits(message, "metadata")).toBe(20);
    expect(gmailUnits(message, "full")).toBe(60);
    expect(gmailUnits(message)).toBe(60);
    expect(gmailUnits("/gmail/v1/users/me/messages")).toBe(5);
    expect(gmailUnits("/upload/gmail/v1/users/me/messages/send?uploadType=multipart")).toBe(100);
    expect(gmailUnits(`${message}/attachments/x`)).toBe(20);
    expect(gmailUnits("/gmail/v1/users/me/history")).toBe(2);
  });

  it("asks background reads to wait until enough of the last minute has passed", () => {
    let now = 0;
    const usage = new GmailUsage(() => now);
    usage.add(1_000);
    now = 10_000;
    usage.add(2_900);
    expect(usage.waitMs(100)).toBe(0);
    // The first call leaves the minute at 60 s, and that is room enough.
    expect(usage.waitMs(200)).toBe(50_000);
    // More than that needs the second call gone too.
    expect(usage.waitMs(1_200)).toBe(60_000);
    now = 60_000;
    expect(usage.waitMs(200)).toBe(0);
  });

  it("lets a read larger than the whole allowance go on in an empty minute", () => {
    let now = 0;
    const usage = new GmailUsage(() => now);
    expect(usage.waitMs(9_000)).toBe(0);
    usage.add(20);
    expect(usage.waitMs(9_000)).toBe(60_000);
  });
});
