import { describe, expect, it } from "@rstest/core";
import { canDrift, checkCopy, copyBlocks, similarity } from "./copy-drift.js";

const answer = [
  "The draft:",
  "",
  "```",
  "Hi Ana, the invoice for March is attached. Payment is due on 12 April.",
  "```",
  "",
  "> Run `brew install jq` first.",
  "",
  "| Day | Plan |",
  "|---|---|",
  "| Sat | Lake |",
].join("\n");

describe("copyBlocks", () => {
  it("takes fenced blocks, quoted runs and tables", () => {
    expect(copyBlocks(answer)).toEqual([
      "Hi Ana, the invoice for March is attached. Payment is due on 12 April.",
      "Run `brew install jq` first.",
      "| Day | Plan |\n|---|---|\n| Sat | Lake |",
    ]);
    expect(copyBlocks("Just prose.")).toEqual([]);
  });
});

describe("checkCopy", () => {
  it("counts a block copied exactly, wherever the answer had it", () => {
    const said =
      "Here it is:\n\n> Hi Ana, the invoice for March is attached. Payment is due on 12 April.";
    expect(checkCopy(said, answer)).toEqual({ blocks: 1, exact: 1, drifted: [] });
    // A block the answer wrote as prose counts as exact too.
    expect(checkCopy("```\nThe draft:\n```", answer)).toEqual({ blocks: 1, exact: 1, drifted: [] });
  });

  it("reports a block that nearly matches one of the answer but differs", () => {
    const said = "```\nHi Ana, the invoice for March is attached. Payment is due on 14 April.\n```";
    const check = checkCopy(said, answer);
    expect(check.exact).toBe(0);
    expect(check.drifted).toHaveLength(1);
    expect(check.drifted[0]).toBeGreaterThan(0.9);
  });

  it("counts a table re-padded to other column widths as exact", () => {
    expect(checkCopy("| Day | Plan |\n|---|---|\n| Sat | Lake |", answer).exact).toBe(1);
    expect(checkCopy("| Day   | Plan |\n|-------|------|\n| Sat   | Lake |", answer)).toEqual({
      blocks: 1,
      exact: 1,
      drifted: [],
    });
  });

  it("ignores a block of the Concierge's own that matches nothing", () => {
    expect(checkCopy("> Something else entirely, my own words.", answer)).toEqual({
      blocks: 1,
      exact: 0,
      drifted: [],
    });
  });
});

describe("similarity", () => {
  it("is 1 for the same text up to trailing spaces, and compares long text by line", () => {
    expect(similarity("a  \nb", "a\nb")).toBe(1);
    const long = Array.from({ length: 400 }, (_, index) => `line ${index}`).join("\n");
    expect(similarity(long, long.replace("line 7\n", "line seven\n"))).toBeGreaterThan(0.99);
  });
});

describe("canDrift", () => {
  it("skips a pair too different in length to be 0.8 alike, before comparing it", () => {
    expect(canDrift("a".repeat(100), "a".repeat(70))).toBe(true);
    expect(canDrift("a".repeat(100), "a".repeat(60))).toBe(false);
    // So a block that only starts like one of the answer's is never compared.
    const long = "x".repeat(2_000);
    expect(checkCopy(`\`\`\`\n${"x".repeat(500)}y\n\`\`\``, `\`\`\`\n${long}\n\`\`\``)).toEqual({
      blocks: 1,
      exact: 0,
      drifted: [],
    });
  });
});
