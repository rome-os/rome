import { describe, expect, it } from "@rstest/core";
import {
  isLimitedTier,
  lowestTier,
  memoryTurnTiers,
  sameTools,
  tierOf,
  turnTierBlock,
} from "./turn-tier.js";

describe("a turn's tier", () => {
  it("follows who asked, or the source a caller names", () => {
    expect(tierOf({ kind: "guardian", userId: "seat" })).toBe("team");
    expect(tierOf({ kind: "visitor", accountId: "acct-ann" })).toBe("team");
    expect(tierOf({ kind: "community", account: { platform: "discord", id: "tao" } })).toBe(
      "community",
    );
    // Rome's own code with no person behind it is Rome's own work; a caller
    // the policy does not name is limited.
    expect(tierOf(undefined)).toBe("rome");
    expect(tierOf({ kind: "anonymous" })).toBe("event");
    expect(tierOf(undefined, "rome")).toBe("rome");
    expect(tierOf(undefined, "event")).toBe("event");
    // A community account stays one whatever its caller names.
    expect(tierOf({ kind: "community" }, "rome")).toBe("community");
  });

  it("runs a continuation at the tier its turn ran at, limited when none is kept", () => {
    const recorded = (turnId: string) => (turnId === "t-team" ? "team" : null);
    const guardian = { kind: "guardian", userId: "seat" };
    expect(tierOf(guardian, { continues: "t-team" }, recorded)).toBe("team");
    expect(tierOf(guardian, { continues: "t-gone" }, recorded)).toBe("event");
    expect(tierOf(undefined, { continues: null }, recorded)).toBe("event");
  });

  it("keeps each turn's first record", () => {
    const records = memoryTurnTiers();
    records.record({ turnId: "t", sessionId: "s", tier: "event" });
    records.record({ turnId: "t", sessionId: "s", tier: "team" });
    expect(records.tierOf("t")).toBe("event");
    expect(records.tierOf("other")).toBeNull();
  });

  it("takes the lowest tier of the inputs a turn holds", () => {
    expect(lowestTier(["team", "rome"])).toBe("rome");
    expect(lowestTier(["team", "event", "community"])).toBe("community");
    expect(lowestTier([])).toBe("team");
  });

  it("limits the tools of a community account's turn and an outside event's, and opens them with a line", () => {
    expect(isLimitedTier("community")).toBe(true);
    expect(isLimitedTier("event")).toBe(true);
    expect(isLimitedTier("team")).toBe(false);
    expect(isLimitedTier("rome")).toBe(false);
    expect(turnTierBlock("community")).toBe('<turn_tier tier="community"/>');
    expect(turnTierBlock("team")).toBeNull();
  });

  it("lets inputs share a turn only when they have the same tools", () => {
    expect(sameTools("team", "rome")).toBe(true);
    expect(sameTools("community", "community")).toBe(true);
    expect(sameTools("community", "event")).toBe(false);
    expect(sameTools("team", "event")).toBe(false);
  });
});
