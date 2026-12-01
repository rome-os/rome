/**
 * Dream's checkout reviewer looks over the checkouts the sweep's rules
 * cleared. The rules prove no commit or file is lost. The reviewer knows what
 * code cannot: that the guardian asked to keep a folder, or that a routine,
 * skill, app or memory note relies on it being at that path. It can only keep
 * a checkout, so nothing it reads can make the sweep remove one.
 */
import type { AgentRunnerInterface } from "@rome-os/app-runtime";
import type { Candidate, CandidateReview } from "./checkouts.js";

export const CHECKOUT_REVIEW_AGENT = "dream-checkout-review";

export function reviewPrompt(candidates: Candidate[], memoryDir: string): string {
  const list = candidates
    .map(
      (c) =>
        // No branch name: a cloned repository chooses it, and it is not needed.
        `- ${c.path} (origin: ${c.origin ?? "none"}, last used ${c.lastChangedAt.toISOString().slice(0, 10)})`,
    )
    .join("\n");
  return [`Memory directory: ${memoryDir}`, "", "Checkouts Dream is about to delete:", list].join(
    "\n",
  );
}

/**
 * The candidates a verdict keeps, with a reason each. A path that is not a
 * candidate is ignored. Null when the verdict is not `{ keep: [...] }`.
 */
export function keepFromVerdict(
  verdict: unknown,
  candidates: Candidate[],
): Map<string, string> | null {
  const keep = (verdict as { keep?: unknown } | null)?.keep;
  if (!Array.isArray(keep)) return null;
  const paths = new Set(candidates.map((c) => c.path));
  const kept = new Map<string, string>();
  for (const entry of keep) {
    const { path, reason } = (entry ?? {}) as { path?: unknown; reason?: unknown };
    if (typeof path === "string" && paths.has(path)) {
      kept.set(
        path,
        typeof reason === "string" && reason.trim() ? reason.trim() : "kept on review",
      );
    }
  }
  return kept;
}

export function agentReview(agentRunner: AgentRunnerInterface, memoryDir: string): CandidateReview {
  return async (candidates) => {
    let verdict: unknown = null;
    for await (const event of agentRunner.run({
      agentName: CHECKOUT_REVIEW_AGENT,
      prompt: reviewPrompt(candidates, memoryDir),
    })) {
      if (event.type === "error") return null;
      if (event.type === "result") {
        // The agent declares an outputSchema, so the verdict arrives parsed.
        // `content` is its JSON when a provider reports only that.
        try {
          verdict = event.structuredOutput ?? JSON.parse(event.content);
        } catch {
          verdict = null;
        }
      }
    }
    return keepFromVerdict(verdict, candidates);
  };
}
