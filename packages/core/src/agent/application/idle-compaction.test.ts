import { describe, expect, it } from "@rstest/core";
import { idleCompactionWindow } from "./idle-compaction.js";

const MINUTE = 60_000;

describe("idleCompactionWindow", () => {
  it("starts six minutes before the cache goes and ends one minute before", () => {
    expect(
      idleCompactionWindow({ contextTokens: 200_000, promptCacheMinutes: 60, lastTurnAt: 0 }),
    ).toEqual({ from: 54 * MINUTE, until: 59 * MINUTE });
    expect(
      idleCompactionWindow({ contextTokens: 200_000, promptCacheMinutes: 30, lastTurnAt: 0 }),
    ).toEqual({ from: 24 * MINUTE, until: 29 * MINUTE });
  });

  it("leaves a thread below the threshold, or of no known size", () => {
    for (const contextTokens of [199_999, undefined]) {
      expect(
        idleCompactionWindow({ contextTokens, promptCacheMinutes: 60, lastTurnAt: 0 }),
      ).toBeNull();
    }
  });

  it("leaves a thread whose cache goes too soon to act on", () => {
    expect(
      idleCompactionWindow({
        contextTokens: 300_000,
        promptCacheMinutes: undefined,
        lastTurnAt: 0,
      }),
    ).toBeNull();
  });
});
