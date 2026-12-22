import { describe, expect, it } from "@rstest/core";
import { PICK_CASES } from "./pick-cases.js";
import { instructionsOf, matches, pickReport, pickedOf } from "./pick.js";

describe("instructionsOf", () => {
  it("reads systemPromptPrefix unindented, up to the next key", () => {
    const yaml = "name: x\nsystemPromptPrefix: |\n  First line.\n\n  - A rule.\nnext: y\n";
    expect(instructionsOf(yaml)).toBe("First line.\n\n- A rule.");
  });
});

describe("pickedOf", () => {
  it("reads the depth the answer names last", () => {
    expect(pickedOf("Deep")).toBe("deep");
    expect(pickedOf("Not quick: standard.")).toBe("standard");
    expect(pickedOf("none")).toBe("none");
    expect(pickedOf("I would start it.")).toBeNull();
  });
});

describe("matches", () => {
  it("counts a depth left out as standard, the default", () => {
    expect(matches({ depth: "standard" }, "none")).toBe(true);
    expect(matches({ depth: "quick" }, "none")).toBe(false);
    expect(matches({ depth: "deep" }, null)).toBe(false);
  });

  it("counts no depth as a miss on a scheduled case, which chat_start refuses", () => {
    const weekly = PICK_CASES.find((c) => c.id === "weekly-deadlines");
    if (!weekly) throw new Error("no weekly-deadlines case");
    expect(matches(weekly, "none")).toBe(false);
    expect(matches(weekly, "standard")).toBe(true);
  });
});

describe("PICK_CASES", () => {
  it("names each case once and covers every depth", () => {
    expect(new Set(PICK_CASES.map((c) => c.id)).size).toBe(PICK_CASES.length);
    expect(new Set(PICK_CASES.map((c) => c.depth))).toEqual(new Set(["quick", "standard", "deep"]));
  });
});

describe("pickReport", () => {
  it("shows each case's picks and the share matched by depth", () => {
    const [first] = PICK_CASES;
    if (!first) throw new Error("no cases");
    const report = pickReport([{ case: first, picks: [first.depth, null] }]);
    expect(report).toContain(`| ${first.id} | ${first.depth} | ${first.depth}, ? | 1/2 |`);
    expect(report).toContain(`${first.depth} 1/2`);
  });
});
