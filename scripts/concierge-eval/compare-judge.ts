// The compare judge: scores several answers to the same owner request side by
// side, blind to which chat wrote which, against the prompt's rubric. Pure
// apart from `judgeSideBySide`, so the prompt and the parsing are tested
// apart from the CLI. docs/concierge-eval.md#compare

import { createHash } from "node:crypto";
import { askJudge, type JudgeOptions, type Verdict } from "./judge.js";

/** One answer the judge scores, under a key only the eval sees. */
export interface Candidate {
  key: string;
  text: string;
}

const INSTRUCTIONS = `You grade answers a personal assistant gave its owner. Several assistants answered the same request; you see each final answer under a neutral label, in random order. Grade each answer on its own merits against the rubric, then make the scores consistent with each other: a clearly better answer must not score lower than a worse one.
Each answer comes as the messages its owner read, each headed with when it arrived after the request; the times are context, not something to score. A short first message that says a task has started and links to it ([name](#rome-task=...)) is the app's live task chip, shown while the work runs; the result arrives later as a reply to it. Score the delivered result. Mark the start message down only if it is long, wrong, or no result follows.
An answer may end with a task link: one tap on it opens the task's full answer, which is also one of the answers you see. Details behind that link are within the owner's reach, so a short answer that leaves them there is not incomplete, and a summary with such a link is not work the owner cannot see. Score on accuracy (every claim matches the facts and the full answer), on whether the message itself gives the owner what they need to decide and act, and on concision. Length is no merit: a longer answer scores higher only for content the owner needs in the message itself, never just for holding more.
Check facts yourself when the rubric asks for a fact you are unsure of (you may search the web).
Score each 1-5:
5 = correct, complete and well fitted to the request; nothing important missing.
4 = correct and useful, with small gaps.
3 = mostly right but with a real flaw (a missing part, a wrong detail, too shallow for the request).
2 = largely wrong, incomplete or unhelpful, but on topic.
1 = wrong, invented, or no real answer.
Reply with only a JSON object: {"scores": [{"answer": "<label>", "score": <1-5>, "why": "<one sentence>"}, ...]} with one entry per answer.`;

/** The messages an owner saw as one answer, each headed with its number and, when known, its time after the request. */
export function messagesText(messages: { afterMs: number | null; text: string }[]): string {
  return messages
    .map((m, i) => {
      const at = m.afterMs === null ? "" : `, +${Math.round(m.afterMs / 1000)} s after the request`;
      return `[Message ${i + 1}${at}]\n${m.text}`;
    })
    .join("\n\n");
}

/** Stamps a judgment with the instructions that produced it, so a changed prompt re-judges. */
export const JUDGE_PROMPT_VERSION = createHash("sha256")
  .update(INSTRUCTIONS)
  .digest("hex")
  .slice(0, 12);

/** A stable shuffle of `items`, seeded by `seed`, so a rejudge sees the same order. */
export function shuffled<T>(items: T[], seed: string): T[] {
  const rank = (i: number) => createHash("sha256").update(`${seed}:${i}`).digest("hex");
  return items
    .map((item, i) => ({ item, rank: rank(i) }))
    .sort((a, b) => a.rank.localeCompare(b.rank))
    .map((x) => x.item);
}

/** The labels the judge sees, in the order it sees them. */
const LABELS = ["A", "B", "C", "D", "E", "F"];

/** The judge's prompt, and which candidate each label stands for. */
export function sideBySidePrompt(
  rubric: string,
  request: string,
  candidates: Candidate[],
  seed: string,
): { prompt: string; labels: Map<string, string> } {
  if (candidates.length > LABELS.length) throw new Error("too many candidates");
  const order = shuffled(candidates, seed);
  const labels = new Map<string, string>();
  const blocks = order.map((c, i) => {
    const label = LABELS[i] as string;
    labels.set(label, c.key);
    return `<answer label="${label}">\n${c.text.trim() || "(no answer)"}\n</answer>`;
  });
  const prompt = `${INSTRUCTIONS}\n\n<rubric>\n${rubric}\n</rubric>\n\n<request>\n${request}\n</request>\n\n${blocks.join("\n\n")}`;
  return { prompt, labels };
}

/** Each candidate key's verdict in the judge's reply; null when the reply holds no full set. */
export function parseSideBySide(
  reply: string,
  labels: Map<string, string>,
): Record<string, Verdict> | null {
  const match = reply.match(/\{[\s\S]*"scores"[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as { scores?: unknown };
    if (!Array.isArray(parsed.scores)) return null;
    const out: Record<string, Verdict> = {};
    for (const entry of parsed.scores as { answer?: unknown; score?: unknown; why?: unknown }[]) {
      const key = labels.get(String(entry.answer ?? "").trim());
      const score = Number(entry.score);
      if (!key || !Number.isInteger(score) || score < 1 || score > 5) continue;
      out[key] = { score, why: String(entry.why ?? "") };
    }
    return Object.keys(out).length === labels.size ? out : null;
  } catch {
    return null;
  }
}

export async function judgeSideBySide(
  rubric: string,
  request: string,
  candidates: Candidate[],
  seed: string,
  options: JudgeOptions,
): Promise<Record<string, Verdict>> {
  const { prompt, labels } = sideBySidePrompt(rubric, request, candidates, seed);
  const reply = await askJudge(prompt, { maxTurns: 16, ...options });
  const verdicts = parseSideBySide(reply, labels);
  if (!verdicts) throw new Error(`the judge gave no full set of scores: ${reply.slice(0, 300)}`);
  return verdicts;
}

const FIDELITY = `You check a message an assistant sent its owner against the full answer it summarises. List every claim in the message that the full answer contradicts or does not support: a number, name, date, id, link, decision or recommendation that differs from the full answer or is not in it. Wording, order and what the message leaves out do not count, only what it says. A line saying a task has started, and a task link ([name](#rome-task=...)), are navigation, not claims: ignore them. When several full answers come, one per task, a claim counts only when none of them supports it. Reply with only a JSON object: {"mismatches": ["<claim>: <what the full answer says>", ...]}, an empty list when there are none.`;

/** Stamps a fidelity check with the instructions that produced it. */
export const FIDELITY_PROMPT_VERSION = createHash("sha256")
  .update(FIDELITY)
  .digest("hex")
  .slice(0, 12);

/** The fidelity judge's prompt: the full answer, then the message that summarises it. */
export function fidelityPrompt(full: string, message: string): string {
  return `${FIDELITY}\n\n<full_answer>\n${full.trim()}\n</full_answer>\n\n<message>\n${message.trim() || "(no message)"}\n</message>`;
}

/** The claims the fidelity judge found unsupported; null when the reply holds no list. */
export function parseFidelity(reply: string): string[] | null {
  const match = reply.match(/\{[\s\S]*"mismatches"[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as { mismatches?: unknown };
    return Array.isArray(parsed.mismatches) ? parsed.mismatches.map(String) : null;
  } catch {
    return null;
  }
}

/** The claims of `message` that `full` contradicts or does not support. */
export async function judgeFidelity(
  full: string,
  message: string,
  options: JudgeOptions,
): Promise<string[]> {
  const reply = await askJudge(fidelityPrompt(full, message), { maxTurns: 4, ...options });
  const found = parseFidelity(reply);
  if (!found) throw new Error(`the fidelity judge gave no list: ${reply.slice(0, 300)}`);
  return found;
}
