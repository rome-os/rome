import { describe, expect, it } from "@rstest/core";
import { agentReview, keepFromVerdict, reviewPrompt } from "./checkout-review.js";
import type { Candidate } from "./checkouts.js";

const candidates: Candidate[] = [
  { path: "/p/default/a", origin: "https://x/a.git", branch: "main", lastChangedAt: new Date(0) },
  { path: "/p/default/b", origin: null, branch: null, lastChangedAt: new Date(0) },
];

function runner(events: Array<Record<string, unknown>>) {
  const calls: Array<{ agentName: string; prompt: string }> = [];
  return {
    calls,
    async *run(params: { agentName: string; prompt: string }) {
      calls.push(params);
      yield* events;
    },
  };
}

describe("checkout review", () => {
  it("lists every candidate and the memory directory in the prompt", () => {
    const prompt = reviewPrompt(candidates, "/m");
    expect(prompt).toContain("Memory directory: /m");
    expect(prompt).toContain("- /p/default/a (origin: https://x/a.git, last used");
    expect(prompt).not.toContain("main");
    expect(prompt).toContain("- /p/default/b (origin: none, last used");
  });

  it("keeps only listed candidates", () => {
    const verdict = {
      keep: [
        { path: "/p/default/a", reason: "A routine works in it." },
        { path: "/etc", reason: "not a candidate" },
        { path: "/p/default/b", reason: " " },
      ],
    };
    expect(keepFromVerdict(verdict, candidates)).toEqual(
      new Map([
        ["/p/default/a", "A routine works in it."],
        ["/p/default/b", "kept on review"],
      ]),
    );
    expect(keepFromVerdict({ keep: [] }, candidates)).toEqual(new Map());
    expect(keepFromVerdict({ keep: "none" }, candidates)).toBeNull();
    expect(keepFromVerdict(null, candidates)).toBeNull();
  });

  it("runs the reviewer agent and reads its structured verdict", async () => {
    const keep = [{ path: "/p/default/b", reason: "Memory points at it." }];
    const r = runner([{ type: "result", content: "", structuredOutput: { keep } }]);
    const review = agentReview(r as never, "/m");
    expect(await review(candidates)).toEqual(new Map([["/p/default/b", "Memory points at it."]]));
    expect(r.calls[0]?.agentName).toBe("dream-checkout-review");

    const fromContent = agentReview(
      runner([{ type: "result", content: '{"keep": []}' }]) as never,
      "/m",
    );
    expect(await fromContent(candidates)).toEqual(new Map());
  });

  it("has no verdict when the agent fails or answers without one", async () => {
    const failed = runner([{ type: "error", error: "out of credits" }]);
    expect(await agentReview(failed as never, "/m")(candidates)).toBeNull();
    const prose = runner([{ type: "result", content: "Nothing needs to stay." }]);
    expect(await agentReview(prose as never, "/m")(candidates)).toBeNull();
  });
});
