// What the Concierge did behind a compare chat, read from the stack's log:
// how it forwarded task answers by their result kind, the milestones its
// task chats reported, and what its own turns cost, apart for the turns a
// person's message started and those task events started. Pure, so it is
// tested apart from a stack. docs/concierge-eval.md#compare

import { type TimedTurn, quantile } from "./timing.js";

/** One `answer_forward` call, as `concierge.answer_forward` logs it. */
export interface ForwardLine {
  chatId: string;
  taskChatId: string;
  resultKind: string;
  personWrote: boolean;
  sent: boolean;
}

/** One `progress_report` call, as `concierge.milestone` logs it. */
export interface MilestoneLine {
  chatId: string;
  taskId: string;
  kind: string;
}

/** The `data` of each log line whose message is `message`, in log order. */
export function logData<T>(logs: string, message: string): T[] {
  const found: T[] = [];
  for (const line of logs.split("\n")) {
    if (!line.includes(message)) continue;
    try {
      const parsed = JSON.parse(line) as { message?: string; data?: T };
      if (parsed.message === message && parsed.data) found.push(parsed.data);
    } catch {}
  }
  return found;
}

export interface TurnStats {
  n: number;
  efforts: string[];
  p50Ms: number | null;
  p95Ms: number | null;
  /** Mean prompt tokens per turn: input, cache read and cache write together. */
  promptTok: number | null;
  outTok: number | null;
}

export function turnStats(turns: TimedTurn[]): TurnStats {
  const mean = (values: number[]) =>
    values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;
  return {
    n: turns.length,
    efforts: [...new Set(turns.map((t) => t.effort ?? "default"))],
    p50Ms: quantile(
      turns.map((t) => t.durationMs),
      0.5,
    ),
    p95Ms: quantile(
      turns.map((t) => t.durationMs),
      0.95,
    ),
    promptTok: mean(turns.map((t) => t.inputTokens + t.cacheReadTokens + t.cacheWriteTokens)),
    outTok: mean(turns.map((t) => t.outputTokens)),
  };
}

export interface Signals {
  /** `answer_forward` calls by result kind: sent, refused, and sent although not a deliverable because a person wrote that turn. */
  forwards: Record<string, { sent: number; refused: number; letThrough: number }>;
  /** Milestones the task chats reported, by kind. */
  milestones: Record<string, number>;
  /** The Concierge's turns a person's message started, and those task events started. */
  turns: { guardian: TurnStats; system: TurnStats };
  /** Concierge tool calls over the chat's turns that send to a task chat. */
  chatSends: number;
  /** Tasks the Concierge started over the chat's turns. Absent from runs before it was read. */
  tasksStarted?: number;
  /** Writes to the chat's instructions (`concierge.instructions`). */
  instructionWrites?: number;
  /** Task questions the Concierge answered for the owner (`concierge.decided`). */
  decided?: number;
  /** Task answers that state their check on a "Checked:" line. */
  checked?: number;
  /** Messages the owner read after each of their messages, before the next. */
  stepMessages: number[];
}

/** A task answer's line that states its check. */
export const CHECKED_LINE = /(^|\n)[\s>*_-]*(Checked|已检查|检查)[*_]*\s*[:：]/i;

export function signalsOf(
  logs: string,
  chatId: string,
  taskChatIds: string[],
  turns: TimedTurn[],
  stepMessages: number[],
  taskAnswers: string[] = [],
): Signals {
  const forwards: Signals["forwards"] = {};
  for (const line of logData<ForwardLine>(logs, "concierge.answer_forward")) {
    if (line.chatId !== chatId) continue;
    const kind = (forwards[line.resultKind] ??= { sent: 0, refused: 0, letThrough: 0 });
    if (!line.sent) kind.refused++;
    else {
      kind.sent++;
      if (line.personWrote && line.resultKind !== "deliverable" && line.resultKind !== "unstated")
        kind.letThrough++;
    }
  }
  const milestones: Record<string, number> = {};
  for (const line of logData<MilestoneLine>(logs, "concierge.milestone")) {
    if (!taskChatIds.includes(line.chatId)) continue;
    milestones[line.kind] = (milestones[line.kind] ?? 0) + 1;
  }
  return {
    forwards,
    milestones,
    turns: {
      guardian: turnStats(turns.filter((t) => t.trigger === "guardian")),
      system: turnStats(turns.filter((t) => t.trigger === "system")),
    },
    chatSends: turns.reduce((sum, t) => sum + (t.tools.chat_send ?? 0), 0),
    tasksStarted: turns.reduce((sum, t) => sum + (t.tools.chat_start ?? 0), 0),
    instructionWrites: logData<{ chatId: string }>(logs, "concierge.instructions").filter(
      (line) => line.chatId === chatId,
    ).length,
    decided: logData<{ chatId: string }>(logs, "concierge.decided").filter(
      (line) => line.chatId === chatId,
    ).length,
    checked: taskAnswers.filter((answer) => CHECKED_LINE.test(answer)).length,
    stepMessages,
  };
}

const secs = (ms: number | null) => (ms === null ? "–" : (ms / 1000).toFixed(1));
const tok = (n: number | null) => (n === null ? "–" : n.toLocaleString("en-US"));
const turnCell = (s: TurnStats) =>
  s.n
    ? `${s.n} @ ${s.efforts.join("/")}: p50 ${secs(s.p50Ms)}s, ${tok(s.promptTok)} in, ${tok(s.outTok)} out`
    : "–";

/** A table of each run's signals, for the runs that have them. */
export function signalsMarkdown(
  runs: { id: string; config: string; run: number; signals?: Signals }[],
): string {
  const rows = runs.filter((r) => r.signals);
  if (!rows.length) return "";
  const lines = [
    "## What the Concierge did",
    "",
    'Read from the stack\'s log. Forwards: `answer_forward` calls by the result kind the conclusion states, sent / refused, and "let through" when a non-deliverable went whole because a person wrote that turn. Turns: count @ effort, p50 duration, mean prompt and output tokens per turn. Messages per step: what the owner read after each of their messages.',
    "",
    "| Prompt | Config | Run | Forwards | Milestones | chat_start | chat_send | Decided | Instructions | Checked | Guardian turns | Task-event turns | Messages per step |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of rows.sort(
    (a, b) => a.id.localeCompare(b.id) || a.config.localeCompare(b.config),
  )) {
    const s = r.signals as Signals;
    const forwards =
      Object.entries(s.forwards)
        .map(
          ([k, v]) =>
            `${k} ${v.sent}/${v.refused}${v.letThrough ? ` (${v.letThrough} let through)` : ""}`,
        )
        .join(", ") || "–";
    const milestones =
      Object.entries(s.milestones)
        .map(([k, v]) => `${k} ${v}`)
        .join(", ") || "–";
    lines.push(
      `| ${r.id} | ${r.config} | ${r.run} | ${forwards} | ${milestones} | ${s.tasksStarted ?? "–"} | ${s.chatSends} | ${s.decided ?? "–"} | ${s.instructionWrites ?? "–"} | ${s.checked ?? "–"} | ${turnCell(s.turns.guardian)} | ${turnCell(s.turns.system)} | ${s.stepMessages.join(", ")} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}
