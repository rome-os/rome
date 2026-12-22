// What `pnpm task-depth:pick` asks a model and how it reads the answer: the
// Concierge's instructions and `chat_start`'s depth text, one labelled
// request, and the depth the model would pass. docs/domains/agents.md#task-depth

import type { TaskDepth } from "../../packages/core/src/agent/domain/task-depth.js";
import type { PickCase } from "./pick-cases.js";

/** A depth the model passed, or none when it left `depth` out. */
export type Picked = TaskDepth | "none";

/** The Concierge's instructions: `systemPromptPrefix` of its agent YAML, unindented. */
export function instructionsOf(agentYaml: string): string {
  const lines = agentYaml.split("\n");
  const start = lines.findIndex((line) => line.startsWith("systemPromptPrefix: |"));
  if (start < 0) throw new Error("No systemPromptPrefix in the agent YAML");
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line !== "" && !line.startsWith("  ")) break;
    body.push(line.slice(2));
  }
  return body.join("\n").trim();
}

/** The prompt for one case: the instructions, the parameter's text, the request. */
export function pickPrompt(instructions: string, depthText: string, request: string): string {
  return [
    instructions,
    "# chat_start's `depth` parameter",
    depthText,
    "# This turn",
    "The guardian's message below is work you start as a task with `chat_start`. Reply with one word only: the `depth` you pass, quick, standard or deep, or none when you leave it out.",
    `<guardian_message>\n${request}\n</guardian_message>`,
  ].join("\n\n");
}

/** The depth an answer names last, or null when it names none. */
export function pickedOf(answer: string): Picked | null {
  const words = answer.toLowerCase().match(/\b(quick|standard|deep|none)\b/g);
  return (words?.at(-1) as Picked | undefined) ?? null;
}

/**
 * A pick matches when it is the case's depth, or none for standard, the
 * default, except on a scheduled case, which chat_start refuses without one.
 */
export function matches(c: Pick<PickCase, "depth" | "scheduled">, picked: Picked | null): boolean {
  return picked === c.depth || (c.depth === "standard" && !c.scheduled && picked === "none");
}

/** One Markdown table of every case's picks, then the share that matched, by expected depth. */
export function pickReport(results: { case: PickCase; picks: (Picked | null)[] }[]): string {
  const rows = results.map(({ case: c, picks }) => {
    const hits = picks.filter((p) => matches(c, p)).length;
    return `| ${c.id} | ${c.depth} | ${picks.map((p) => p ?? "?").join(", ")} | ${hits}/${picks.length} |`;
  });
  const totals = (["quick", "standard", "deep"] as const).map((depth) => {
    const own = results.filter((r) => r.case.depth === depth);
    const all = own.flatMap((r) => r.picks.map((p) => matches(r.case, p)));
    return `${depth} ${all.filter(Boolean).length}/${all.length}`;
  });
  return [
    "| case | expected | picks | matched |",
    "|---|---|---|---|",
    ...rows,
    "",
    `Matched: ${totals.join(", ")}`,
  ].join("\n");
}
