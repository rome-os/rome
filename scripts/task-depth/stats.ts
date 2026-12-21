// How each task depth does in use: what a task costs, how often the
// Concierge moves one up, how often its work is started again as a new task,
// and how often a deep task ends after a few calls. Read from what Rome
// already records: the `concierge.task_depth` log line of each start and move,
// and the `model.turn` span of each turn. docs/domains/agents.md#task-depth

import { type CostRow, ownTurns, turnUsd } from "../concierge-eval/cost.js";

export const DEPTHS = ["quick", "standard", "deep"] as const;
export type Depth = (typeof DEPTHS)[number];

const rank = (depth: Depth) => DEPTHS.indexOf(depth);
const isDepth = (value: unknown): value is Depth => DEPTHS.includes(value as Depth);

/** One `concierge.task_depth` line: a task started at a depth, or moved to one. */
export interface DepthEvent {
  at: number;
  /** The Concierge chat that started or moved the task. */
  concierge: string;
  task: string;
  via: "chat_start" | "chat_send";
  depth: Depth;
  effort: string | null;
}

/** One `model.turn` span of a task chat, or of a subagent it called. */
export type TurnRow = CostRow & {
  /** The turn's start, epoch ms. */
  at: number;
  ms: number;
};

/** What the Rome database holds about a task: its chat's name and the Concierge chat messages made into it. */
export interface TaskInfo {
  title: string;
  /** Keys of the guardian messages it was started or followed up for. */
  messages: string[];
}

export interface StatsOptions {
  /** A deep task that made at most this many model calls so far counts as fast. */
  fastCalls: number;
  /** A new task this soon after an earlier one, on a like name, counts as the earlier one done again. */
  redoWindowMs: number;
  /** How alike two names must be, 0 to 1, to count as the same work. */
  redoSimilarity: number;
  /**
   * A move's line is logged once its message is delivered, so a turn that
   * starts this much before it is the one the move started.
   */
  moveGraceMs: number;
}

export const DEFAULT_STATS_OPTIONS: StatsOptions = {
  fastCalls: 5,
  redoWindowMs: 7 * 24 * 60 * 60 * 1000,
  redoSimilarity: 0.5,
  moveGraceMs: 30_000,
};

export interface TaskStat {
  task: string;
  concierge: string;
  startedAt: number;
  startDepth: Depth;
  /** The depth it ended at: higher than it started when it was moved up. */
  depth: Depth;
  movedUp: boolean;
  /**
   * Dollars, all of its turns at every depth; null when it has no turn yet,
   * as a scheduled task before its first run, or a turn its provider did not
   * account for or Rome has no rates for.
   */
  usd: number | null;
  /** Model calls its turns made, as far as their providers said. */
  calls: number;
  /** It has a turn, and every turn's provider said how many calls it made. */
  callsKnown: boolean;
  turns: number;
  ms: number;
}

export interface DepthRow {
  depth: Depth;
  tasks: number;
  /** Per task, of the tasks whose every turn could be priced. */
  usd: { mean: number; p50: number; p90: number; priced: number } | null;
  movedUp: number;
  /** Of the tasks the database names; null without the database. */
  redone: { redone: number; named: number } | null;
  /** Deep tasks only. */
  /** Deep tasks only: those within the fast calls so far, of those whose calls are known. */
  endedFast: { fast: number; known: number } | null;
}

export interface TurnDepthRow {
  depth: Depth;
  effort: string;
  turns: number;
  /** The turns that could be priced, and what they cost. */
  priced: number;
  usd: number;
}

export interface RedonePair {
  earlier: string;
  later: string;
  earlierTitle: string;
  laterTitle: string;
  similarity: number;
}

export interface DepthStats {
  tasks: TaskStat[];
  byStart: DepthRow[];
  byTurn: TurnDepthRow[];
  redone: RedonePair[] | null;
}

/** Reads one JSON row of the depth query; null for a task started with no depth, such as one on another agent. */
export function depthEventOf(row: Record<string, unknown>): DepthEvent | null {
  const depth = row.depth;
  const via = row.via;
  if (!isDepth(depth) || (via !== "chat_start" && via !== "chat_send")) return null;
  const effort = typeof row.effort === "string" && row.effort !== "null" ? row.effort : "";
  return {
    at: Number(row.at),
    concierge: String(row.concierge ?? ""),
    task: String(row.task ?? ""),
    via,
    depth,
    effort: effort || null,
  };
}

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))] ?? 0;

/**
 * The turn's dollars: the provider's own estimate, else Rome's rates; null
 * when the provider did not account for the turn or neither prices it.
 */
function usdOf(row: TurnRow): number | null {
  if (!row.accounted) return null;
  if (row.costUsd > 0) return row.costUsd;
  const usd = turnUsd(row);
  return usd ? usd.input + usd.cacheRead + usd.cacheWrite + usd.output : null;
}

/**
 * The task chat each turn counts for, by the rule of the eval's cost report
 * (`ownTurns`): its thread key's root, a subagent's included, else the task
 * chat whose turn shares its trace.
 */
export function turnsByTask(turns: TurnRow[], tasks: Set<string>): Map<string, TurnRow[]> {
  const byTask = new Map<string, TurnRow[]>();
  for (const row of ownTurns(turns, "", [...tasks])) {
    const task = row.chat.slice("webchat:".length);
    const list = byTask.get(task) ?? [];
    list.push(row);
    byTask.set(task, list);
  }
  return byTask;
}

/** Two names as alike as their letter pairs are, 0 to 1 (Dice), case, spaces and punctuation aside. */
export function nameSimilarity(a: string, b: string): number {
  const pairs = (text: string) => {
    const letters = Array.from(text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""));
    const out = new Map<string, number>();
    for (let i = 0; i + 1 < letters.length; i++) {
      const pair = letters[i]! + letters[i + 1]!;
      out.set(pair, (out.get(pair) ?? 0) + 1);
    }
    return { out, count: Math.max(0, letters.length - 1) };
  };
  const x = pairs(a);
  const y = pairs(b);
  if (x.count === 0 || y.count === 0) return 0;
  let shared = 0;
  for (const [pair, n] of x.out) shared += Math.min(n, y.out.get(pair) ?? 0);
  return (2 * shared) / (x.count + y.count);
}

/**
 * Tasks whose work was started again as a new task: a later task from the
 * same Concierge chat, within the window, on a like name, that shares no
 * guardian message with it (one request split into parts is no redo). Each
 * earlier task counts once, with the likest later one.
 */
export function redonePairs(
  tasks: TaskStat[],
  info: Map<string, TaskInfo>,
  options: StatsOptions,
): RedonePair[] {
  const pairs: RedonePair[] = [];
  const sorted = [...tasks].sort((a, b) => a.startedAt - b.startedAt);
  for (const [i, earlier] of sorted.entries()) {
    const a = info.get(earlier.task);
    if (!a) continue;
    let best: RedonePair | null = null;
    for (const later of sorted.slice(i + 1)) {
      if (later.startedAt - earlier.startedAt > options.redoWindowMs) break;
      if (later.concierge !== earlier.concierge) continue;
      const b = info.get(later.task);
      if (!b) continue;
      if (a.messages.some((key) => b.messages.includes(key))) continue;
      const similarity = nameSimilarity(a.title, b.title);
      if (similarity < options.redoSimilarity) continue;
      if (!best || similarity > best.similarity) {
        best = {
          earlier: earlier.task,
          later: later.task,
          earlierTitle: a.title,
          laterTitle: b.title,
          similarity,
        };
      }
    }
    if (best) pairs.push(best);
  }
  return pairs;
}

/**
 * The stats of the tasks the events started. A task counts from its
 * `chat_start` line, so one started before the window, or before depths
 * were logged, is left out. A turn runs at the depth of the latest line at
 * or before its start, and the turn a move started, just before the move's
 * line, at the move's depth.
 */
export function depthStats(
  events: DepthEvent[],
  turns: TurnRow[],
  info: Map<string, TaskInfo> | null,
  options: StatsOptions = DEFAULT_STATS_OPTIONS,
): DepthStats {
  const byTaskEvents = new Map<string, DepthEvent[]>();
  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    const list = byTaskEvents.get(event.task) ?? [];
    list.push(event);
    byTaskEvents.set(event.task, list);
  }
  const started = [...byTaskEvents.entries()].filter(([, list]) => list[0]?.via === "chat_start");
  const taskTurns = turnsByTask(turns, new Set(started.map(([task]) => task)));
  const tasks: TaskStat[] = [];
  const byTurn = new Map<string, TurnDepthRow>();
  for (const [task, list] of started) {
    const start = list[0]!;
    const rows = taskTurns.get(task) ?? [];
    let usd: number | null = rows.length ? 0 : null;
    // A move's line comes after its delivery: the task's own turn that started
    // last within the grace before the line, with its subagents, is the turn
    // the move started.
    const movedBy = new Map<TurnRow, DepthEvent>();
    for (const event of list) {
      if (event.via !== "chat_send") continue;
      const moveTurn = rows
        .filter(
          (row) =>
            row.thread === `webchat:${task}` &&
            row.at < event.at &&
            row.at >= event.at - options.moveGraceMs,
        )
        .sort((a, b) => b.at - a.at)[0];
      if (!moveTurn) continue;
      for (const row of rows) {
        if (row.trace === moveTurn.trace && row.at >= moveTurn.at && row.at < event.at) {
          movedBy.set(row, event);
        }
      }
    }
    for (const row of rows) {
      const cost = usdOf(row);
      usd = cost === null || usd === null ? null : usd + cost;
      const at =
        movedBy.get(row) ?? [...list].reverse().find((event) => event.at <= row.at) ?? start;
      const key = `${at.depth}\u0000${at.effort ?? "?"}`;
      const line = byTurn.get(key) ?? {
        depth: at.depth,
        effort: at.effort ?? "?",
        turns: 0,
        priced: 0,
        usd: 0,
      };
      line.turns += 1;
      if (cost !== null) {
        line.priced += 1;
        line.usd += cost;
      }
      byTurn.set(key, line);
    }
    const top = list.reduce(
      (max, event) => (rank(event.depth) > rank(max) ? event.depth : max),
      start.depth,
    );
    tasks.push({
      task,
      concierge: start.concierge,
      startedAt: start.at,
      startDepth: start.depth,
      depth: top,
      movedUp: rank(top) > rank(start.depth),
      usd,
      calls: rows.reduce((n, row) => n + row.calls, 0),
      callsKnown: rows.length > 0 && rows.every((row) => row.calls > 0),
      turns: rows.length,
      ms: rows.reduce((n, row) => n + row.ms, 0),
    });
  }
  const redone = info ? redonePairs(tasks, info, options) : null;
  const redoneTasks = new Set(redone?.map((pair) => pair.earlier));
  const byStart = DEPTHS.map((depth): DepthRow => {
    const own = tasks.filter((task) => task.startDepth === depth);
    const priced = own
      .map((task) => task.usd)
      .filter((usd): usd is number => usd !== null)
      .sort((a, b) => a - b);
    return {
      depth,
      tasks: own.length,
      usd: priced.length
        ? {
            mean: priced.reduce((n, usd) => n + usd, 0) / priced.length,
            p50: percentile(priced, 0.5),
            p90: percentile(priced, 0.9),
            priced: priced.length,
          }
        : null,
      movedUp: own.filter((task) => task.movedUp).length,
      redone: info
        ? {
            redone: own.filter((task) => redoneTasks.has(task.task)).length,
            named: own.filter((task) => info.has(task.task)).length,
          }
        : null,
      endedFast:
        depth === "deep"
          ? {
              fast: own.filter((task) => task.callsKnown && task.calls <= options.fastCalls).length,
              known: own.filter((task) => task.callsKnown).length,
            }
          : null,
    };
  });
  return {
    tasks,
    byStart,
    byTurn: [...byTurn.values()].sort(
      (a, b) => rank(a.depth) - rank(b.depth) || a.effort.localeCompare(b.effort),
    ),
    redone,
  };
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const share = (n: number, of: number) => (of ? `${n} (${Math.round((100 * n) / of)}%)` : "0");

/** The stats as Markdown. Task names appear only with `showNames`: they are the guardian's words. */
export function statsMarkdown(
  stats: DepthStats,
  meta: { since: string; instances: number },
  options: StatsOptions = DEFAULT_STATS_OPTIONS,
  showNames = false,
): string {
  const lines = [
    `# Task depth since ${meta.since}`,
    "",
    `${stats.tasks.length} task(s) the Concierge started, on ${meta.instances} instance(s).`,
    "",
    `| Started at | Tasks | Cost per task (mean / p50 / p90) | Moved up | Redone as a new task | Deep, within ${options.fastCalls} calls so far |`,
    "|---|---|---|---|---|---|",
    ...stats.byStart.map((row) => {
      const cells = [
        row.depth,
        row.tasks,
        row.usd
          ? `${usd(row.usd.mean)} / ${usd(row.usd.p50)} / ${usd(row.usd.p90)}${row.usd.priced < row.tasks ? ` (${row.usd.priced} priced)` : ""}`
          : "–",
        row.depth === "deep" ? "–" : share(row.movedUp, row.tasks),
        row.redone === null
          ? "needs --db"
          : row.redone.named
            ? `${share(row.redone.redone, row.redone.named)}${row.redone.named < row.tasks ? ` of ${row.redone.named} named` : ""}`
            : "none named",
        row.endedFast === null
          ? "–"
          : `${share(row.endedFast.fast, row.endedFast.known)}${row.endedFast.known < row.tasks ? ` of ${row.endedFast.known} with known calls` : ""}`,
      ];
      return `| ${cells.join(" | ")} |`;
    }),
    "",
    "| Turn ran at | Effort | Turns | Cost | Cost per turn |",
    "|---|---|---|---|---|",
    ...stats.byTurn.map((row) => {
      const partial = row.priced < row.turns ? ` (${row.priced} priced)` : "";
      const cost = row.priced ? `${usd(row.usd)}${partial}` : "–";
      const perTurn = row.priced ? usd(row.usd / row.priced) : "–";
      return `| ${row.depth} | ${row.effort} | ${row.turns} | ${cost} | ${perTurn} |`;
    }),
  ];
  if (stats.redone?.length) {
    lines.push(
      "",
      `Redone: a later task from the same chat within ${Math.round(options.redoWindowMs / 86_400_000)} days, names at least ${options.redoSimilarity} alike.`,
      "",
    );
    for (const pair of stats.redone) {
      lines.push(
        showNames
          ? `- ${pair.similarity.toFixed(2)} "${pair.earlierTitle}" → "${pair.laterTitle}"`
          : `- ${pair.similarity.toFixed(2)} ${pair.earlier} → ${pair.later}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

const quote = (value: string) => value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const sinceOf = (iso: string) => quote(iso.replace("T", " ").replace("Z", ""));
const instanceFilter = (instance: string | undefined) =>
  instance ? `AND ResourceAttributes['service.instance.id'] = '${quote(instance)}'` : "";

/** The SQL that reads the depth lines since `sinceIso`, for rome-obs ClickHouse. */
export function depthEventsSql(sinceIso: string, instance?: string): string {
  return `
SELECT toUnixTimestamp64Milli(Timestamp) AS at,
  ResourceAttributes['service.instance.id'] AS instance,
  LogAttributes['chatId'] AS concierge, LogAttributes['taskChatId'] AS task,
  LogAttributes['via'] AS via, LogAttributes['depth'] AS depth, LogAttributes['effort'] AS effort
FROM default.otel_logs
WHERE Body = 'concierge.task_depth'
  AND Timestamp >= toDateTime64('${sinceOf(sinceIso)}', 3)
  ${instanceFilter(instance)}
ORDER BY at
FORMAT JSONEachRow`;
}

/**
 * The SQL that reads the model turns of the task chats the depth lines name,
 * and of the subagents they called, since `sinceIso`. A subagent's turn may
 * name no chat, so every model turn of a trace that holds one of theirs comes.
 */
export function taskTurnsSql(sinceIso: string, instance?: string): string {
  const since = `toDateTime64('${sinceOf(sinceIso)}', 3)`;
  const num = (attr: string) => `toUInt64OrZero(SpanAttributes['${attr}'])`;
  return `
WITH tasks AS (
  SELECT DISTINCT LogAttributes['taskChatId'] AS task FROM default.otel_logs
  WHERE Body = 'concierge.task_depth' AND Timestamp >= ${since} ${instanceFilter(instance)}
),
traces AS (
  SELECT DISTINCT TraceId FROM default.otel_traces
  WHERE SpanName = 'model.turn' AND Timestamp >= ${since} ${instanceFilter(instance)}
    AND extract(SpanAttributes['channel.thread_key'], '^webchat:([^:]+)') IN (SELECT task FROM tasks)
)
SELECT TraceId AS trace, SpanName AS name,
  toUnixTimestamp64Milli(Timestamp) AS at, intDiv(Duration, 1000000) AS ms,
  SpanAttributes['channel.thread_key'] AS thread, SpanAttributes['model.id'] AS model,
  ${num("input_tokens")} AS input, ${num("cache_read_input_tokens")} AS cacheRead,
  ${num("cache_creation_input_tokens")} AS cacheWrite, ${num("output_tokens")} AS output,
  ${num("num_turns")} AS calls,
  toFloat64OrZero(SpanAttributes['estimated_cost_usd']) AS costUsd,
  SpanAttributes['turn.id'] AS turn,
  mapContains(SpanAttributes, 'input_tokens') AS accounted
FROM default.otel_traces
WHERE SpanName = 'model.turn' AND Timestamp >= ${since} AND TraceId IN (SELECT TraceId FROM traces)
FORMAT JSONEachRow`;
}

/** Reads one JSON row of the turns query. */
export function turnRowOf(row: Record<string, unknown>): TurnRow {
  return {
    trace: String(row.trace),
    name: String(row.name),
    thread: String(row.thread ?? ""),
    model: String(row.model ?? ""),
    input: Number(row.input),
    cacheRead: Number(row.cacheRead),
    cacheWrite: Number(row.cacheWrite),
    output: Number(row.output),
    calls: Number(row.calls),
    costUsd: Number(row.costUsd),
    turn: String(row.turn ?? ""),
    accounted: Boolean(Number(row.accounted)),
    at: Number(row.at),
    ms: Number(row.ms),
  };
}
