/**
 * The main agent's look over the checkouts the sweep's rules cleared. The
 * rules prove no commit or file is lost. The main agent knows what code
 * cannot: that the guardian asked to keep a folder, or that a routine, skill,
 * app or memory note relies on it being at that path. It can only keep a
 * checkout, so nothing it reads can make the sweep remove one.
 */
import type { AgentRunnerInterface } from "@rome-os/app-runtime";
import type { Candidate, CandidateReview } from "./checkouts.js";

export function reviewPrompt(candidates: Candidate[]): string {
  const list = candidates
    .map(
      (c) =>
        `- ${c.path} (origin: ${c.origin ?? "none"}, branch: ${c.branch ?? "detached"}, last used ${c.lastChangedAt.toISOString().slice(0, 10)})`,
    )
    .join("\n");
  return [
    "Dream is about to delete these spare git checkouts to free disk space. Code already checked that each loses no commit or file: every commit is on a remote or in another checkout of the same repository that stays, the tree is clean, and nothing changed in it for 3 days.",
    "",
    list,
    "",
    "Check whether anything still needs one of these folders at its path. For example, the guardian asked to keep it, or a memory note, skill, routine or app refers to that path or works in it. Search memory, the journal, skills, routines and the apps' sources for each path. Only read: do not change, move or delete anything.",
    "",
    'End your reply with one JSON object and nothing after it: {"keep": [{"path": "<path from the list>", "reason": "<one short sentence>"}]}. Use an empty list when nothing needs to stay.',
  ].join("\n");
}

/** The candidates the reply keeps, with a reason each. Null when the reply has no valid verdict. */
export function parseKeep(reply: string, candidates: Candidate[]): Map<string, string> | null {
  const start = reply.lastIndexOf('{"keep"');
  const json = start === -1 ? null : reply.slice(start).replace(/\s*```\s*$/, "");
  let parsed: unknown;
  try {
    parsed = json === null ? null : JSON.parse(json);
  } catch {
    return null;
  }
  const keep = (parsed as { keep?: unknown } | null)?.keep;
  if (!Array.isArray(keep)) return null;
  const paths = new Set(candidates.map((c) => c.path));
  const verdict = new Map<string, string>();
  for (const entry of keep) {
    const { path, reason } = (entry ?? {}) as { path?: unknown; reason?: unknown };
    if (typeof path === "string" && paths.has(path)) {
      verdict.set(
        path,
        typeof reason === "string" && reason.trim() ? reason.trim() : "kept by the main agent",
      );
    }
  }
  return verdict;
}

export function mainAgentReview(agentRunner: AgentRunnerInterface): CandidateReview {
  return async (candidates) => {
    let reply = "";
    for await (const event of agentRunner.run({
      agentName: "core:main",
      prompt: reviewPrompt(candidates),
    })) {
      if (event.type === "error") return null;
      if (event.type === "result") reply = event.content;
    }
    return parseKeep(reply, candidates);
  };
}
