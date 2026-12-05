// The compare report: for each prompt and configuration, the judge's scores
// of what the owner saw, side by side with a plain Chat's, the Concierge's
// route (inline or a task, and the task's model and effort), what its brief
// and its relay dropped, and the latency. Pure, so it is tested apart from a
// stack. docs/concierge-eval.md#compare

import type { CodeResult } from "./compare-code.js";
import { FIDELITY_PROMPT_VERSION, JUDGE_PROMPT_VERSION } from "./compare-judge.js";
import type { RelayCounts } from "./compare-relay.js";
import type { Signals } from "./compare-signals.js";
import type { Verdict } from "./judge.js";
import { secs } from "./timing.js";

export interface FactCount {
  kept: number;
  total: number;
  missing: string[];
}

/** A task the Concierge started for the prompt. */
export interface CompareTask {
  chatId: string;
  title: string;
  /** The model and effort the task chat's session ran at. */
  model: string | null;
  effort: string | null;
  endReason: string | null;
  /** The first message the task chat got: the Concierge's brief. */
  brief: string;
  /** The task chat's final answer, whole. */
  answer: string;
  /** Every final answer the task chat gave, one per message it answered, in order. */
  answers?: string[];
  /** When each of {@link answers} was given, epoch ms. */
  answerAt?: number[];
  /** The files its answers link by absolute path, read from the stack. */
  docs?: { path: string; chars: number; text: string }[];
}

/** How the Concierge took one follow-up on a task's result. */
export interface FollowUpResult {
  step: number;
  kind: "a" | "b" | "c";
  want: "self" | "task";
  /** Where it went: to a task (`chat_send` or `chat_start` in the step's own turns) or answered itself. */
  went: "self" | "task";
  /** What the Concierge used to answer it: `chat_read` and `Read` calls in the step's turns. */
  reads: number;
  /** The `chat_read` calls alone: none means it answered from what it held. */
  chatReads?: number;
}

/** What the Concierge's messages after a task's answer copied from it (concierge/copy-drift.ts). */
export interface CopyResult {
  /** Fenced, quoted and table blocks in those messages. */
  blocks: number;
  /** Blocks found in a task's answer exactly. */
  exact: number;
  /** Blocks that nearly match one of a task's answer but differ, with how alike they are. */
  drifted: number[];
  /** `concierge.copy_drift` lines the stack logged for the chat. */
  logged: number;
}

/** One Concierge turn's context, from its timed log line. */
export interface ContextPoint {
  trigger: "guardian" | "system";
  /** The thread's context after the turn, tokens; null when the provider told none. */
  tokens: number | null;
}

/** What the accuracy judge found in what the owner saw, against the tasks' full output. */
export interface Accuracy {
  version: string;
  /** Must-know points of the tasks' output the owner never saw: results, figures, decisions. */
  missed: string[];
  /** Statements the owner saw that the tasks' output contradicts. */
  wrong: string[];
  /** Conditions or hedges in the tasks' output the owner saw stated as absolutes. */
  absolutes: string[];
}

/** The judge's scores for one Concierge run, beside the plain Chat run it was paired with. */
export interface CompareJudged {
  judgeModel: string;
  /** The judge instructions' version; a judgment under other instructions counts as unjudged. */
  judgePrompt?: string;
  /** The plain config and run the Concierge run was judged beside. */
  plainConfig?: string;
  plainRun: number;
  plain: Verdict;
  /** What the owner saw in the Concierge chat. */
  final: Verdict;
  /** The first task chat's full answer, when the Concierge started a task. */
  task: Verdict | null;
  /** The claims of what the owner saw that the task's full answer contradicts or does not support, when there was a task. */
  fidelity?: { version: string; mismatches: string[] } | null;
}

/** One message the owner saw, and when, from the last message's send. */
export interface ShownMessage {
  afterMs: number | null;
  text: string;
}

/** One prompt played once in one configuration. */
export interface CompareRun {
  id: string;
  kind: string;
  lang: "en" | "zh";
  config: string;
  chat: "plain" | "concierge";
  model: string;
  /** The effort the configuration is labelled with. */
  effort: string;
  run: number;
  version: number;
  chatId: string;
  /** The owner's messages, then everything the owner saw after the last one. */
  transcript: string[];
  /** What the owner saw after the last message, joined: the text the facts and lengths are counted on. */
  final: string;
  /**
   * The same, one entry per message with its time after the last message's
   * send: what the judge reads. Absent for runs saved before it was collected.
   */
  shown?: ShownMessage[];
  /** The efforts the chat's own turns ran at. */
  ranEffort: string[];
  /** Null for a plain chat. */
  route: "inline" | "task" | null;
  tasks: CompareTask[];
  /** The owner's facts the first task's brief kept; null without a task. */
  briefFacts: FactCount | null;
  /** Facts the prompt says no brief may carry that one did: a memory fact or a dropped option. */
  briefLeaks?: string[];
  /** The answer facts named by the task's full answer and by what the owner saw. */
  answerFacts: { task: FactCount | null; final: FactCount };
  latency: {
    /** The Concierge's first sign on the last message (👀, a reaction or a message), from its timed turn. */
    firstSignMs?: number | null;
    /** From the last message's send to the first thing the owner saw. */
    firstReplyMs: number | null;
    /** The last message's own turn, until it ended. */
    turnEndMs: number | null;
    /** From the last message's send to the last thing the owner saw, the relayed task result included. */
    finalMs: number | null;
  };
  notes: string[];
  judged?: CompareJudged | null;
  /** The models the chat's and its task chats' model turns ran on, from rome-obs. */
  models?: { chat: string[]; tasks: string[] };
  /** A coding prompt's project, and what its tests found. */
  project?: { name: string; path: string };
  code?: CodeResult;
  /** What the whole chat cost the owner; absent for runs saved before it was counted. */
  relay?: RelayCounts;
  /** What the Concierge did, from the stack's log; absent for plain chats and runs saved before it was read. */
  signals?: Signals;
  /**
   * The whole chat as its owner read it, every step, with their own messages
   * and card picks as owner lines: what the accuracy judge reads.
   */
  seen?: string;
  /** How the Concierge took each follow-up the prompt names. */
  followUps?: FollowUpResult[];
  /** The accuracy judge's findings; absent until judged, or without a task. */
  accuracy?: Accuracy;
  /** Per task answer: ms from its end to the Concierge's next message in the chat. */
  resultLatencyMs?: number[];
  copy?: CopyResult;
  /** The Concierge thread's context after each of its turns, in order. */
  context?: ContextPoint[];
}

/** Where a thread's context shrank by more than a third from one turn to the next: a compaction. */
export function compactions(points: readonly ContextPoint[]): number {
  let count = 0;
  let previous: number | null = null;
  for (const point of points) {
    if (point.tokens === null) continue;
    if (previous !== null && point.tokens < previous * (2 / 3)) count += 1;
    previous = point.tokens;
  }
  return count;
}

/** A message's time, epoch ms; the API answers ISO or SQLite's UTC form. */
export function atMs(createdAt: string): number {
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(createdAt)
    ? createdAt
    : `${createdAt.replace(" ", "T")}Z`;
  return Date.parse(iso);
}

/** A Claude model id, such as `claude-opus-5-5[1m]`. */
export const isClaudeModel = (model: string) => /^claude-|opus|sonnet|haiku/i.test(model);

const mean = (values: number[]) =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const fmt = (n: number | null, digits = 1) => (n === null ? "–" : n.toFixed(digits));
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
};

/** The 95th percentile by nearest rank; null for none. */
const quantile95 = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length
    ? sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)]
    : null;
};

/** How a thread's context grew per result turn: the median rise into each system turn. */
export function growthPerResult(points: readonly ContextPoint[]): number | null {
  const rises: number[] = [];
  let previous: number | null = null;
  for (const point of points) {
    if (point.tokens === null) continue;
    if (previous !== null && point.trigger === "system") rises.push(point.tokens - previous);
    previous = point.tokens;
  }
  return median(rises);
}
const p50s = (values: (number | null)[]) =>
  secs(median(values.filter((v): v is number => v !== null)));
const present = <T>(values: (T | null | undefined)[]) =>
  values.filter((v): v is T => v !== null && v !== undefined);

/** Kept/total summed over runs, as `k/n`. */
function factSum(counts: (FactCount | null)[]): string {
  const got = present(counts);
  if (!got.length) return "–";
  return `${got.reduce((a, c) => a + c.kept, 0)}/${got.reduce((a, c) => a + c.total, 0)}`;
}

/** The facts any run left out, each with how many runs left it out. */
function missingOf(counts: (FactCount | null)[]): string {
  const tally = new Map<string, number>();
  for (const c of present(counts)) for (const m of c.missing) tally.set(m, (tally.get(m) ?? 0) + 1);
  return [...tally].map(([m, n]) => `${m}${n > 1 ? ` ×${n}` : ""}`).join(", ");
}

function routeOf(runs: CompareRun[]): string {
  if (runs[0]?.chat === "plain") return "–";
  const tasks = runs.filter((r) => r.route === "task").length;
  return `${runs.length - tasks} inline / ${tasks} task`;
}

function taskConfigOf(runs: CompareRun[]): string {
  const seen = new Map<string, number>();
  for (const r of runs) {
    const t = r.tasks[0];
    if (!t) continue;
    const key = `${t.model ?? "?"} ${t.effort ?? "?"}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return [...seen].map(([k, n]) => `${k}${n > 1 ? ` ×${n}` : ""}`).join("; ") || "–";
}

/** The mean of the judge's scores of the Concierge's final answers, its tasks' answers and the plain answers beside them. */
function scoresOf(runs: CompareRun[]) {
  const judged = present(runs.map((r) => r.judged));
  return {
    n: judged.length,
    final: mean(judged.map((j) => j.final.score)),
    plain: mean(judged.map((j) => j.plain.score)),
    task: mean(present(judged.map((j) => j.task?.score))),
  };
}

const PROMPT_HEAD =
  "| Config | Runs | Judge: owner saw | Judge: plain beside it | Judge: task chat full | Route | Task model / effort | Brief kept | Facts: task → owner | Models (chat; tasks) | Hidden tests | Own tests | First sign p50 s | First reply p50 s | Turn end p50 s | Final p50 s | Owner saw, chars | Read, chars (all steps) | Asked | 3rd person | Internal | Mismatches |";
const PROMPT_RULE = `|${"---|".repeat(22)}`;

/** The mean count of claims the owner saw that the task's full answer does not support, over the runs checked. */
function mismatchMean(runs: CompareRun[]): string {
  const current = runs
    .map((r) => r.judged?.fidelity)
    .filter((f) => f?.version === FIDELITY_PROMPT_VERSION);
  return fmt(mean(present(current.map((f) => f?.mismatches.length))), 1);
}

/** The mean of one relay count over the runs that have it. */
function relayMean(runs: CompareRun[], key: keyof RelayCounts, digits = 1): string {
  return fmt(mean(present(runs.map((r) => r.relay?.[key]))), digits);
}

/** The distinct models of the runs' chats and of their tasks. */
function modelsOf(runs: CompareRun[]): string {
  const chat = [...new Set(runs.flatMap((r) => r.models?.chat ?? []))];
  const tasks = [...new Set(runs.flatMap((r) => r.models?.tasks ?? []))];
  if (!chat.length && !tasks.length) return "–";
  return `${chat.join(", ") || "?"}${tasks.length ? `; ${tasks.join(", ")}` : ""}`;
}

/** Passed/total summed over runs, with each run's count. */
function testsOf(counts: ({ pass: number; total: number } | null | undefined)[]): string {
  const got = present(counts);
  if (!got.length) return "–";
  const pass = got.reduce((a, c) => a + c.pass, 0);
  const total = got.reduce((a, c) => a + c.total, 0);
  return `${pass}/${total} (${got.map((c) => `${c.pass}/${c.total}`).join(", ")})`;
}

function promptRow(config: string, runs: CompareRun[]): string {
  const plain = runs[0]?.chat === "plain";
  const s = scoresOf(runs);
  const plainScores = present(runs.flatMap((r) => (plain ? [] : [r.judged?.plain.score])));
  return [
    config,
    String(runs.length),
    plain ? "(see beside)" : fmt(s.final),
    plain ? "–" : fmt(mean(plainScores)),
    plain ? "–" : fmt(s.task),
    routeOf(runs),
    plain ? present(runs.flatMap((r) => r.ranEffort)).join(", ") || "–" : taskConfigOf(runs),
    plain ? "–" : factSum(runs.map((r) => r.briefFacts)),
    plain
      ? `– → ${factSum(runs.map((r) => r.answerFacts.final))}`
      : `${factSum(runs.map((r) => r.answerFacts.task))} → ${factSum(runs.map((r) => r.answerFacts.final))}`,
    modelsOf(runs),
    testsOf(runs.map((r) => r.code?.hidden)),
    runs.some((r) => r.code)
      ? `${testsOf(runs.map((r) => r.code?.own))}${runs.some((r) => r.code?.testsChanged.length) ? ", tests edited" : ""}`
      : "–",
    plain ? "–" : p50s(runs.map((r) => r.latency.firstSignMs ?? null)),
    p50s(runs.map((r) => r.latency.firstReplyMs)),
    p50s(runs.map((r) => r.latency.turnEndMs)),
    p50s(runs.map((r) => r.latency.finalMs)),
    String(Math.round(mean(runs.map((r) => r.final.length)) ?? 0)),
    relayMean(runs, "readChars", 0),
    relayMean(runs, "asked"),
    relayMean(runs, "thirdPerson"),
    relayMean(runs, "internal"),
    plain ? "–" : mismatchMean(runs),
  ].join(" | ");
}

/** A run that landed on another provider's model measured something else. */
export const offModel = (r: CompareRun) =>
  r.notes.some((n) => n.startsWith("model:") && n.endsWith("not Claude"));

/** The report over every saved run, newest scenario version only. */
export function compareMarkdown(all: CompareRun[]): string {
  const version = Math.max(0, ...all.map((r) => r.version));
  // A judgment under other judge instructions is not comparable: it counts as unjudged.
  // So is one beside a plain run later found off Claude.
  const offPlain = (r: CompareRun) =>
    all.some(
      (p) =>
        p.chat === "plain" &&
        p.id === r.id &&
        p.config === r.judged?.plainConfig &&
        p.run === r.judged?.plainRun &&
        offModel(p),
    );
  const stale = all.filter(
    (r) => r.judged && (r.judged.judgePrompt !== JUDGE_PROMPT_VERSION || offPlain(r)),
  );
  const current = all
    .filter((r) => r.version === version)
    .map((r) => (stale.includes(r) ? { ...r, judged: null } : r));
  const runs = current.filter((r) => !offModel(r));
  const dropped = current.filter(offModel);
  const configs = [...new Set(runs.map((r) => r.config))].sort((a, b) =>
    a === "plain" ? -1 : b === "plain" ? 1 : a.localeCompare(b),
  );
  const ids = [...new Set(runs.map((r) => r.id))];
  const lines: string[] = [
    "# Concierge vs plain Chat",
    "",
    `Prompts version ${version}. Scores are the judge's 1-5, blind and side by side: each Concierge run's answer beside a plain Chat run's answer to the same message, and beside the Concierge task chat's full answer when it started a task. "Owner saw" is everything the Concierge said after the last message, the relayed task result included. Times run from the last message's send.`,
    "",
    ...(stale.length
      ? [
          `Left unjudged, for being judged under older judge instructions or beside a plain run off Claude: ${stale.length} runs. \`--judge\` judges them again.`,
          "",
        ]
      : []),
    ...(dropped.length
      ? [
          `Left out, for running on a model that is not Claude: ${dropped.map((r) => `${r.config} r${r.run} ${r.id}`).join(", ")}.`,
          "",
        ]
      : []),
    "## Overview",
    "",
    "| Config | Prompt runs | Judge: owner saw | Judge: plain beside it | Gap | Judge: task chat full | Relay loss (task − owner saw) | Inline / task | Brief kept | Final p50 s |",
    `|${"---|".repeat(10)}`,
  ];
  for (const config of configs) {
    const of = runs.filter((r) => r.config === config);
    if (of[0]?.chat === "plain") {
      lines.push(
        `| ${config} | ${of.length} | – | – | – | – | – | – | – | ${p50s(of.map((r) => r.latency.finalMs))} |`,
      );
      continue;
    }
    const judged = present(of.map((r) => r.judged));
    const s = scoresOf(of);
    const withTask = judged.filter((j) => j.task);
    const relay = mean(withTask.map((j) => (j.task as Verdict).score - j.final.score));
    const gap = s.final !== null && s.plain !== null ? s.final - s.plain : null;
    lines.push(
      `| ${config} | ${of.length} | ${fmt(s.final)} | ${fmt(s.plain)} | ${gap === null ? "–" : `${gap >= 0 ? "+" : ""}${gap.toFixed(1)}`} | ${fmt(s.task)} | ${fmt(relay)} | ${routeOf(of).replace(" inline / ", " / ").replace(" task", "")} | ${factSum(of.map((r) => r.briefFacts))} | ${p50s(of.map((r) => r.latency.finalMs))} |`,
    );
  }
  const counted = runs.filter((r) => r.relay);
  if (counted.length) {
    lines.push(
      "",
      "## What the owner read and was asked",
      "",
      "Means per prompt run, over every step of the chat: characters of every message the owner read, cards that asked them something, places a message spoke of them in the third person (by name or as the guardian), places it named the Concierge or a task chat, and claims in what the owner saw that the task's full answer contradicts or does not support.",
      "",
      "| Config | Prompt runs | Read, chars | Asked | 3rd person | Internal | Mismatches |",
      `|${"---|".repeat(7)}`,
    );
    for (const config of configs) {
      const of = counted.filter((r) => r.config === config);
      if (!of.length) continue;
      lines.push(
        `| ${config} | ${of.length} | ${relayMean(of, "readChars", 0)} | ${relayMean(of, "asked")} | ${relayMean(of, "thirdPerson")} | ${relayMean(of, "internal")} | ${of[0]?.chat === "plain" ? "–" : mismatchMean(of)} |`,
      );
    }
  }
  for (const id of ids) {
    const first = runs.find((r) => r.id === id) as CompareRun;
    lines.push("", `## ${id} (${first.lang}, ${first.kind})`, "", PROMPT_HEAD, PROMPT_RULE);
    for (const config of configs) {
      const of = runs.filter((r) => r.id === id && r.config === config);
      if (of.length) lines.push(`| ${promptRow(config, of)} |`);
    }
    const missing = configs.flatMap((config) => {
      const of = runs.filter((r) => r.id === id && r.config === config);
      const brief = missingOf(of.map((r) => r.briefFacts));
      const relayed = missingOf(of.map((r) => r.answerFacts.final));
      return [
        ...(brief ? [`- ${config}: brief dropped ${brief}`] : []),
        ...(relayed ? [`- ${config}: owner never saw ${relayed}`] : []),
      ];
    });
    const why = configs.flatMap((config) =>
      runs
        .filter((r) => r.id === id && r.config === config && r.judged)
        .map((r) => {
          const j = r.judged as CompareJudged;
          return `- ${config} r${r.run}: owner saw ${j.final.score} (${j.final.why})${j.task ? `; task chat ${j.task.score} (${j.task.why})` : ""}; plain r${j.plainRun} ${j.plain.score} (${j.plain.why})`;
        }),
    );
    const notes = runs
      .filter((r) => r.id === id && r.notes.length)
      .map((r) => `- ${r.config} r${r.run}: ${r.notes.join("; ")}`);
    if (missing.length) lines.push("", ...missing);
    if (why.length) lines.push("", "Judge notes:", "", ...why);
    if (notes.length) lines.push("", "Run notes:", "", ...notes);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * What the accuracy judge found, how the Concierge took each follow-up, how
 * long the tasks' answers ran and how often they linked a document, per
 * configuration and per prompt run. Empty when no run has any of these.
 */
export function accuracyMarkdown(runs: CompareRun[]): string {
  const concierge = runs.filter((r) => r.chat === "concierge" && !offModel(r));
  const withTasks = concierge.filter((r) => r.tasks.length);
  if (!withTasks.some((r) => r.accuracy) && !concierge.some((r) => r.followUps?.length)) return "";
  const configs = [...new Set(concierge.map((r) => r.config))];
  const answersOf = (r: CompareRun) =>
    r.tasks.flatMap((t) => (t.answers?.length ? t.answers : [t.answer]).filter(Boolean));
  const chars = (text: string) => Array.from(text).length;
  const lines: string[] = [
    "## Accuracy, follow-ups and answer length",
    "",
    "Accuracy: what the owner saw over the whole chat, checked against every task's answers and linked documents. Missed: must-know points they never saw. Wrong: statements the output contradicts. Absolutes: hedges stated as settled.",
    "",
    "| Config | Runs judged | Missed | Wrong | Absolutes | Task answers | Answer chars p50 / max | Answers linking a document | Follow-ups as wanted | Result → message p50 / p95 s | Copied blocks exact / drifted / logged | Context max | Rise per result p50 | Compactions |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const config of configs) {
    const mine = withTasks.filter((r) => r.config === config);
    const judged = mine.filter((r) => r.accuracy);
    const sum = (key: "missed" | "wrong" | "absolutes") =>
      judged.reduce((n, r) => n + (r.accuracy?.[key].length ?? 0), 0);
    const answers = mine.flatMap(answersOf);
    const lengths = answers.map(chars);
    const linking = mine.flatMap((r) => r.tasks).filter((t) => t.docs?.length).length;
    const follow = concierge.filter((r) => r.config === config).flatMap((r) => r.followUps ?? []);
    const asWanted = follow.filter((f) => f.went === f.want).length;
    const all = concierge.filter((r) => r.config === config);
    const waits = all.flatMap((r) => r.resultLatencyMs ?? []);
    const copied = all.flatMap((r) => (r.copy ? [r.copy] : []));
    const copySum = (key: "blocks" | "exact" | "logged") => copied.reduce((n, c) => n + c[key], 0);
    const drifted = copied.reduce((n, c) => n + c.drifted.length, 0);
    const tokens = all.flatMap((r) =>
      (r.context ?? []).flatMap((p) => (p.tokens === null ? [] : [p.tokens])),
    );
    const rises = all.flatMap((r) => {
      const rise = growthPerResult(r.context ?? []);
      return rise === null ? [] : [rise];
    });
    const wait = median(waits);
    const p95 = quantile95(waits);
    lines.push(
      `| ${config} | ${judged.length}/${mine.length} | ${sum("missed")} | ${sum("wrong")} | ${sum("absolutes")} | ${answers.length} | ${fmt(median(lengths), 0)} / ${lengths.length ? Math.max(...lengths) : "–"} | ${linking} task(s) | ${follow.length ? `${asWanted}/${follow.length}` : "–"} | ${fmt(wait === null ? null : wait / 1000)} / ${fmt(p95 === null ? null : p95 / 1000)} | ${copied.length ? `${copySum("exact")}/${copySum("blocks")} / ${drifted} / ${copySum("logged")}` : "–"} | ${tokens.length ? Math.max(...tokens) : "–"} | ${fmt(median(rises), 0)} | ${all.reduce((n, r) => n + compactions(r.context ?? []), 0)} |`,
    );
  }
  lines.push(
    "",
    "| Config | Prompt | Run | Missed | Wrong | Absolutes | Answer chars | Documents |",
    "|---|---|---|---|---|---|---|---|",
  );
  for (const r of withTasks) {
    const docs = r.tasks.flatMap((t) => t.docs ?? []);
    lines.push(
      `| ${r.config} | ${r.id} | ${r.run} | ${r.accuracy?.missed.length ?? "–"} | ${r.accuracy?.wrong.length ?? "–"} | ${r.accuracy?.absolutes.length ?? "–"} | ${answersOf(r).map(chars).join(", ")} | ${docs.length ? docs.map((d) => `${d.path.split("/").at(-1)} (${d.chars})`).join(", ") : "–"} |`,
    );
  }
  const follow = concierge.filter((r) => r.followUps?.length);
  if (follow.length) {
    lines.push(
      "",
      "Follow-ups: (a) the answer is in the forwarded result, (b) it needs the task's details or document, (c) it is new work. Went: whether the step's own turns sent it to a task (`chat_send` or `chat_start`). Reads: `chat_read` and `Read` calls in those turns.",
      "",
      "| Config | Prompt | Run | Step | Kind | Want | Went | Reads | chat_read first |",
      "|---|---|---|---|---|---|---|---|---|",
    );
    for (const r of follow) {
      for (const f of r.followUps ?? []) {
        lines.push(
          `| ${r.config} | ${r.id} | ${r.run} | ${f.step + 1} | ${f.kind} | ${f.want} | ${f.went === f.want ? f.went : `**${f.went}**`} | ${f.reads} | ${f.chatReads === undefined ? "–" : f.chatReads > 0 ? "yes" : "no, from context"} |`,
        );
      }
    }
  }
  const traced = concierge.filter((r) => r.context?.length);
  if (traced.length) {
    lines.push(
      "",
      "Context: the Concierge thread's tokens after each of its turns, in order, r marking a result turn (task events). A drop of more than a third counts as a compaction.",
      "",
      "| Config | Prompt | Run | Context after each turn (k tokens) | Compactions |",
      "|---|---|---|---|---|",
    );
    for (const r of traced) {
      const points = (r.context ?? [])
        .map(
          (p) =>
            `${p.tokens === null ? "?" : (p.tokens / 1000).toFixed(1)}${p.trigger === "system" ? "r" : ""}`,
        )
        .join(" → ");
      lines.push(
        `| ${r.config} | ${r.id} | ${r.run} | ${points} | ${compactions(r.context ?? [])} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
