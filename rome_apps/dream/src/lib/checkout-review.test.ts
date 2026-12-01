import { describe, expect, it } from "@rstest/core";
import { parseKeep, reviewPrompt } from "./checkout-review.js";
import type { Candidate } from "./checkouts.js";

const candidates: Candidate[] = [
  { path: "/p/default/a", origin: "https://x/a.git", branch: "main", lastChangedAt: new Date(0) },
  { path: "/p/default/b", origin: null, branch: null, lastChangedAt: new Date(0) },
];

describe("checkout review", () => {
  it("lists every candidate in the prompt", () => {
    const prompt = reviewPrompt(candidates);
    expect(prompt).toContain("- /p/default/a (origin: https://x/a.git, branch: main");
    expect(prompt).toContain("- /p/default/b (origin: none, branch: detached");
  });

  it("keeps only listed candidates, from the JSON that ends the reply", () => {
    const reply = [
      'I checked memory. {"keep": "an earlier draft"}',
      "```json",
      '{"keep": [{"path": "/p/default/a", "reason": "A routine works in it."}, {"path": "/etc", "reason": "x"}, {"path": "/p/default/b"}]}',
      "```",
    ].join("\n");
    expect(parseKeep(reply, candidates)).toEqual(
      new Map([
        ["/p/default/a", "A routine works in it."],
        ["/p/default/b", "kept by the main agent"],
      ]),
    );
    expect(parseKeep('{"keep": []}', candidates)).toEqual(new Map());
  });

  it("has no verdict when the reply ends without one", () => {
    expect(parseKeep("Nothing needs to stay.", candidates)).toBeNull();
    expect(parseKeep('{"keep": [', candidates)).toBeNull();
    expect(parseKeep('{"keep": "none"}', candidates)).toBeNull();
  });
});
