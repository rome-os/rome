// What one baseline play cost: the model turns of the Concierge chat and of
// the task chats it started, read from rome-obs, by token kind and in dollars
// at Rome's own rates. docs/concierge-eval.md#cost-per-play

import { walkToRoot } from "../../packages/core/src/agent/domain/session-parent.js";
import { calculateImpliedCostUsd } from "../../packages/core/src/agent/infrastructure/model/provider-accounting.js";

/** One `model.turn` span, or an agent span that tells which chat a trace belongs to. */
export interface CostRow {
  trace: string;
  name: string;
  /** The chat the span names, `webchat:<id>`; empty on spans that name none, such as a subagent's. */
  thread: string;
  model: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** The model calls the turn made; 0 when the provider did not say. */
  calls: number;
  /** The turn's own dollar estimate, which the provider priced request by request; 0 when absent. */
  costUsd: number;
  /** The Rome turn the span belongs to. */
  turn: string;
  /** The provider accounted for the turn; a turn that failed before any usage was not. */
  accounted: boolean;
}

export interface Tokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** One side of a request: the Concierge's own turns, the task chats', or both. */
export interface CostSide {
  tokens: Tokens;
  /** Dollars by token kind; null when a model the side ran on has no rates. */
  usd: (Tokens & { total: number }) | null;
  /** Model turns. */
  turns: number;
  /** Model calls, counting a turn whose provider gave no count as one. */
  calls: number;
}

export interface RequestCost {
  concierge: CostSide;
  task: CostSide;
  total: CostSide;
  /** The models that ran here, so a run that failed over to another provider shows. */
  models: string[];
}

const KINDS = ["input", "cacheRead", "cacheWrite", "output"] as const;

const zero = (): Tokens => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });

const PROVIDERS = ["anthropic", "openai"] as const;

const NO_TOKENS = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

/**
 * Dollars of each token kind of one model turn, or null when Rome has no
 * rates for its model. A turn's tokens add up all its model requests, so they
 * cannot tell which request crossed a long-context threshold: the kinds are
 * priced at base rates, and when the span carries the turn's own estimate,
 * which the provider priced request by request, they are scaled to sum to it.
 */
export function turnUsd(row: Pick<CostRow, "model" | "costUsd" | keyof Tokens>): Tokens | null {
  // The pricing table is the one list of which provider a model belongs to.
  const provider = PROVIDERS.find(
    (name) => calculateImpliedCostUsd(name, row.model, { ...NO_TOKENS }) !== undefined,
  );
  if (!provider) return null;
  const usd = zero();
  for (const kind of KINDS) {
    const usage = { ...NO_TOKENS };
    const field = {
      input: "inputTokens",
      cacheRead: "cacheReadTokens",
      cacheWrite: "cacheWriteTokens",
      output: "outputTokens",
    } as const;
    usage[field[kind]] = row[kind];
    const cost = calculateImpliedCostUsd(provider, row.model, usage);
    if (cost === undefined) return null;
    usd[kind] = cost;
  }
  const base = KINDS.reduce((n, kind) => n + usd[kind], 0);
  if (row.costUsd > 0 && base > 0) {
    for (const kind of KINDS) usd[kind] *= row.costUsd / base;
  }
  return usd;
}

function side(rows: CostRow[]): CostSide {
  const tokens = zero();
  let usd: (Tokens & { total: number }) | null = { ...zero(), total: 0 };
  for (const row of rows) {
    for (const kind of KINDS) tokens[kind] += row[kind];
    const cost = turnUsd(row);
    if (!cost) usd = null;
    else if (usd) {
      for (const kind of KINDS) usd[kind] += cost[kind];
      usd.total += KINDS.reduce((n, kind) => n + cost[kind], 0);
    }
  }
  return {
    tokens,
    usd,
    turns: rows.length,
    calls: rows.reduce((n, row) => n + Math.max(1, row.calls), 0),
  };
}

/** A model turn of the play, with the chat and the side it counts for. */
type OwnTurn<R extends CostRow = CostRow> = R & { side: "concierge" | "task"; chat: string };

/**
 * The play's own model turns, each with the side it counts for. `concierge`
 * is the Concierge chat, `tasks` the task chats it started, `skipTurns` the
 * Rome turns to leave out, such as the setup messages that preload a chat.
 * A turn counts for the chat its thread key leads to, a subagent's included
 * (`webchat:<task>:subagent:<id>`). A trace can hold another chat's turns,
 * such as a relay delivered in the same flush, so a turn that names another
 * chat never counts, and one that names none counts only on a trace of this
 * play's task chats.
 */
export function ownTurns<R extends CostRow>(
  rows: R[],
  concierge: string,
  tasks: string[],
  skipTurns: string[] = [],
): OwnTurn<R>[] {
  const conciergeKey = `webchat:${concierge}`;
  const taskKeys = new Set(tasks.map((id) => `webchat:${id}`));
  const root = (r: CostRow) => (r.thread ? walkToRoot(r.thread).stored : "");
  // A turn that names no chat counts for the one task chat its trace holds;
  // a trace that holds several tells no owner.
  const traceTasks = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!taskKeys.has(root(r))) continue;
    const chats = traceTasks.get(r.trace) ?? new Set<string>();
    chats.add(root(r));
    traceTasks.set(r.trace, chats);
  }
  const traceTask = (trace: string) => {
    const chats = traceTasks.get(trace);
    return chats?.size === 1 ? [...chats][0] : undefined;
  };
  const skip = new Set(skipTurns);
  return rows.flatMap((r): OwnTurn<R>[] => {
    if (r.name !== "model.turn" || skip.has(r.turn)) return [];
    const chat = root(r) || traceTask(r.trace) || "";
    if (chat === conciergeKey) return [{ ...r, side: "concierge", chat }];
    if (taskKeys.has(chat)) return [{ ...r, side: "task", chat }];
    return [];
  });
}

/**
 * The model turns `ownTurns` leaves out because no owner can be told: they
 * name no chat, and their trace holds several of the task chats.
 */
export function sharedTraceTurns(rows: CostRow[], tasks: string[]): number {
  const traces = sharedTraces(rows, tasks);
  return rows.filter((r) => r.name === "model.turn" && !r.thread && traces.has(r.trace)).length;
}

/** The traces that hold a turn naming no chat and several of the task chats. */
export function sharedTraces(rows: CostRow[], tasks: string[]): Set<string> {
  const taskKeys = new Set(tasks.map((id) => `webchat:${id}`));
  const traceTasks = new Map<string, Set<string>>();
  for (const r of rows) {
    const chat = r.thread ? walkToRoot(r.thread).stored : "";
    if (!taskKeys.has(chat)) continue;
    const chats = traceTasks.get(r.trace) ?? new Set<string>();
    chats.add(chat);
    traceTasks.set(r.trace, chats);
  }
  return new Set(
    rows
      .filter(
        (r) => r.name === "model.turn" && !r.thread && (traceTasks.get(r.trace)?.size ?? 0) > 1,
      )
      .map((r) => r.trace),
  );
}

/** The play's cost, by `ownTurns`. */
export function requestCost(
  rows: CostRow[],
  concierge: string,
  tasks: string[],
  skipTurns: string[] = [],
): RequestCost {
  const turns = ownTurns(rows, concierge, tasks, skipTurns);
  return {
    concierge: side(turns.filter((r) => r.side === "concierge")),
    task: side(turns.filter((r) => r.side === "task")),
    total: side(turns),
    models: [...new Set(turns.map((r) => r.model).filter(Boolean))].sort(),
  };
}

/**
 * Why the rows cannot price the play, or null when they can: spans not yet
 * exported, or not at all, and turns the provider never accounted for would
 * read as a free or cheaper play. `timed` are the Concierge turns the log
 * timed, `tasks` the task chats that ran.
 */
export function costGap(
  rows: CostRow[],
  concierge: string,
  tasks: string[],
  timed: string[],
  skipTurns: string[] = [],
): string | null {
  const turns = ownTurns(rows, concierge, tasks, skipTurns);
  if (!turns.length) return "no model spans";
  const shared = sharedTraceTurns(rows, tasks);
  if (shared) return `${shared} model turn(s) on a trace several task chats share`;
  const spanned = new Set(turns.map((r) => r.turn));
  const unspanned = timed.filter((id) => !skipTurns.includes(id) && !spanned.has(id));
  if (unspanned.length) return `no model spans for ${unspanned.length} timed turn(s)`;
  const chats = new Set(turns.map((r) => r.chat));
  const silent = tasks.filter((id) => !chats.has(`webchat:${id}`));
  if (silent.length) return `no model spans for ${silent.length} task chat(s)`;
  const unaccounted = turns.filter((r) => !r.accounted).length;
  if (unaccounted) return `${unaccounted} model turn(s) without the provider's accounting`;
  return null;
}

/** The SQL that reads the model turns of the chats, and the agent spans that place them, for rome-obs ClickHouse. */
export function costSql(chatIds: string[], sinceIso: string): string {
  const keys = chatIds.map((id) => `'webchat:${id.replace(/'/g, "")}'`).join(",");
  const since = sinceIso.replace(/'/g, "").replace("T", " ").replace("Z", "");
  const num = (attr: string) => `toUInt64OrZero(SpanAttributes['${attr}'])`;
  return `
WITH traces AS (
  SELECT DISTINCT TraceId FROM default.otel_traces
  WHERE Timestamp >= toDateTime64('${since}', 3) - INTERVAL 1 MINUTE
    AND SpanAttributes['channel.thread_key'] IN (${keys})
)
SELECT TraceId AS trace, SpanName AS name,
  SpanAttributes['channel.thread_key'] AS thread, SpanAttributes['model.id'] AS model,
  ${num("input_tokens")} AS input, ${num("cache_read_input_tokens")} AS cacheRead,
  ${num("cache_creation_input_tokens")} AS cacheWrite, ${num("output_tokens")} AS output,
  ${num("num_turns")} AS calls,
  toFloat64OrZero(SpanAttributes['estimated_cost_usd']) AS costUsd,
  SpanAttributes['turn.id'] AS turn,
  mapContains(SpanAttributes, 'input_tokens') AS accounted
FROM default.otel_traces
WHERE TraceId IN (SELECT TraceId FROM traces)
  AND (SpanName = 'model.turn' OR SpanName LIKE 'agent:%')
FORMAT JSONEachRow`;
}

/** Reads the cost rows of the chats from rome-obs. */
export async function readCostRows(
  obsUrl: string,
  chatIds: string[],
  sinceIso: string,
): Promise<CostRow[]> {
  const res = await fetch(`${obsUrl.replace(/\/$/, "")}/`, {
    method: "POST",
    headers: { authorization: `Basic ${Buffer.from("default:").toString("base64")}` },
    body: costSql(chatIds, sinceIso),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`rome-obs answered ${res.status}: ${text.slice(0, 200)}`);
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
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
      };
    });
}
