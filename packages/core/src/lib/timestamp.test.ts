import { describe, expect, it } from "@rstest/core";
import { timestampToMillis } from "./timestamp.js";

describe("timestampToMillis", () => {
  it("reads a Date, unix seconds and unix milliseconds as the same time", () => {
    const at = Date.parse("2029-01-30T00:00:00.000Z");
    expect(timestampToMillis(new Date(at))).toBe(at);
    expect(timestampToMillis(at / 1000)).toBe(at);
    expect(timestampToMillis(at)).toBe(at);
  });
});
