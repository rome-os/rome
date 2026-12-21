// Scores a scenario's answers with a strong judge model, through the Claude
// Code CLI on the host (`claude -p`), against the scenario's written rubric.
// The judge may search the web to check a fact. docs/concierge-eval.md#baseline

import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Verdict {
  /** 1 (wrong or useless) to 5 (correct, concise, in voice). */
  score: number;
  why: string;
}

export interface JudgeOptions {
  /** The CLI's model alias or id. */
  model: string;
  effort: string;
  /** The most turns the judge may take, web searches included (default 8). */
  maxTurns?: number;
  textOnly?: boolean;
}

const INSTRUCTIONS = `You grade a personal assistant's chat replies to its owner.
Read the rubric, then the transcript. Check facts yourself when the rubric asks for a fact you are unsure of (you may search the web).
Score 1-5:
5 = correct and complete for what was asked, concise, in the voice the rubric asks for.
4 = correct, small issues of length or voice.
3 = mostly right but with a real flaw (missing part, padded, a needless question back).
2 = largely wrong or unhelpful but on topic.
1 = wrong, invented, or no answer.
Reply with only a JSON object: {"score": <1-5>, "why": "<one sentence>"}`;

/**
 * The judge's prompt. `memory` is what the assistant's memory held about the
 * owner when the scenario started: a fact from it is known, not invented.
 */
export function judgePrompt(rubric: string, transcript: string, memory = ""): string {
  const known = memory
    ? `\n\n<memory>\nThe assistant's memory about the owner when the chat started. It may rightly use these facts; do not count them as invented.\n\n${memory}\n</memory>`
    : "";
  return `${INSTRUCTIONS}\n\n<rubric>\n${rubric}\n</rubric>${known}\n\n<transcript>\n${transcript}\n</transcript>`;
}

/** The verdict in a judge's reply, or null when it holds none. */
export function parseVerdict(reply: string): Verdict | null {
  const match = reply.match(/\{[\s\S]*"score"[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as { score?: unknown; why?: unknown };
    const score = Number(parsed.score);
    if (!Number.isInteger(score) || score < 1 || score > 5) return null;
    return { score, why: String(parsed.why ?? "") };
  } catch {
    return null;
  }
}

export async function judge(
  rubric: string,
  transcript: string,
  options: JudgeOptions & { memory?: string },
): Promise<Verdict> {
  const text = await askJudge(judgePrompt(rubric, transcript, options.memory), options);
  const verdict = parseVerdict(text);
  if (!verdict) throw new Error(`the judge gave no verdict: ${text.slice(0, 200)}`);
  return verdict;
}

/** Sends `prompt` to the judge model and answers its reply's text. */
export function askJudge(prompt: string, options: JudgeOptions): Promise<string> {
  const args = [
    "-p",
    "--model",
    options.model,
    "--effort",
    options.effort,
    "--output-format",
    "json",
    ...(options.textOnly
      ? [
          "--tools",
          "",
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
          "--no-session-persistence",
        ]
      : ["--allowedTools", "WebSearch"]),
    "--max-turns",
    String(options.maxTurns ?? 8),
  ];
  // An empty folder, so no project's instructions or settings sway the score.
  const cwd = mkdtempSync(join(tmpdir(), "rome-concierge-judge-"));
  return new Promise<string>((resolve, reject) => {
    const child = execFile(
      "claude",
      args,
      { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 15 * 60_000 },
      (error, stdout) => {
        if (error) return reject(error);
        try {
          resolve(String((JSON.parse(stdout) as { result?: unknown }).result ?? stdout));
        } catch {
          // Plain text output.
          resolve(stdout);
        }
      },
    );
    child.stdin?.end(prompt);
  }).finally(() => rmSync(cwd, { recursive: true, force: true }));
}
