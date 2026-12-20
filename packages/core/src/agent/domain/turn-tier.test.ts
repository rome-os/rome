import { describe, expect, it } from "@rstest/core";
import { isLimitedTier, lowestTier, sameTools, tierOf, turnTierBlock } from "./turn-tier.js";

describe("a turn's tier", () => {
  it("follows who asked, and what started a turn no person asked for", () => {
    expect(tierOf({ kind: "guardian", userId: "seat" })).toBe("team");
    expect(tierOf({ kind: "visitor", accountId: "acct-ann" })).toBe("team");
    expect(tierOf({ kind: "community", account: { platform: "discord", id: "tao" } })).toBe(
      "community",
    );
    expect(tierOf(undefined)).toBe("rome");
    // A caller the policy does not name is limited, never Rome's own.
    expect(tierOf({ kind: "anonymous" })).toBe("event");
    expect(tierOf(undefined, "event")).toBe("event");
    // A community account stays one whatever started its turn.
    expect(tierOf({ kind: "community" }, "event")).toBe("community");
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
