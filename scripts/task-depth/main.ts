// pnpm task-depth:stats — how each task depth does in use, from rome-obs and,
// for redone tasks, the Rome database. docs/domains/agents.md#task-depth

import { parseArgs } from "node:util";
import Database from "better-sqlite3";
import {
  DEFAULT_STATS_OPTIONS,
  type DepthEvent,
  type TaskInfo,
  depthEventOf,
  depthEventsSql,
  depthStats,
  statsMarkdown,
  taskTurnsSql,
  turnRowOf,
} from "./stats.js";

const USAGE = `pnpm task-depth:stats [--days 14] [--instance <slug>] [--db <rome.db>] [--names]

Options:
  --days N          the tasks started in the last N days (default 14)
  --obs <url>       rome-obs ClickHouse (default $ROME_OBS_QUERY_URL, else the dev stack's);
                    it signs in as $CLICKHOUSE_USERNAME / $CLICKHOUSE_PASSWORD (default: default, no password)
  --instance <slug> one instance's tasks (service.instance.id); all instances by default
  --db <path>       the instance's rome.db, read only, for the tasks started again as new tasks:
                    their chat names live only there
  --names           print the names of the tasks counted as redone (the guardian's own words)
  --fast-calls N    a deep task ended within N model calls counts as ended fast (default ${DEFAULT_STATS_OPTIONS.fastCalls})`;

const { values: args } = parseArgs({
  options: {
    days: { type: "string", default: "14" },
    obs: {
      type: "string",
      default: process.env.ROME_OBS_QUERY_URL ?? "http://clickhouse.rome.localhost:3000",
    },
    instance: { type: "string" },
    db: { type: "string" },
    names: { type: "boolean" },
    "fast-calls": { type: "string", default: String(DEFAULT_STATS_OPTIONS.fastCalls) },
    help: { type: "boolean" },
  },
});

if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

async function query(sql: string): Promise<Record<string, unknown>[]> {
  const user = process.env.CLICKHOUSE_USERNAME ?? "default";
  const password = process.env.CLICKHOUSE_PASSWORD ?? "";
  const res = await fetch(`${args.obs.replace(/\/$/, "")}/`, {
    method: "POST",
    headers: { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` },
    body: sql,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`rome-obs answered ${res.status}: ${text.slice(0, 300)}`);
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** The name of each task chat and the guardian messages made into it, from the instance's database. */
function readTaskInfo(path: string, tasks: string[]): Map<string, TaskInfo> {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const info = new Map<string, TaskInfo>();
    const name = db.prepare("SELECT name FROM rome_sessions WHERE id = ?");
    // Every message the task was made for, as its start may move to a follow-up.
    const messages = db.prepare(
      "SELECT chat_id || ':' || message_key AS message FROM concierge_message_tasks WHERE task_chat_id = ?",
    );
    for (const task of tasks) {
      const row = name.get(task) as { name: string } | undefined;
      if (!row) continue;
      const keys = (messages.all(task) as { message: string }[]).map((m) => m.message);
      info.set(task, { title: row.name, messages: keys });
    }
    return info;
  } finally {
    db.close();
  }
}

async function main() {
  const days = Number(args.days);
  const fastCalls = Number(args["fast-calls"]);
  if (!Number.isFinite(days) || days <= 0 || !Number.isInteger(fastCalls) || fastCalls < 0) {
    console.error(USAGE);
    process.exit(2);
  }
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const rawEvents = await query(depthEventsSql(since, args.instance));
  const events = rawEvents.map(depthEventOf).filter((event): event is DepthEvent => event !== null);
  const turns = (await query(taskTurnsSql(since, args.instance))).map(turnRowOf);
  const info = args.db ? readTaskInfo(args.db, [...new Set(events.map((e) => e.task))]) : null;
  const instances = new Set(rawEvents.map((row) => String(row.instance ?? ""))).size;
  const options = { ...DEFAULT_STATS_OPTIONS, fastCalls };
  const stats = depthStats(events, turns, info, options);
  process.stdout.write(
    statsMarkdown(stats, { since: since.slice(0, 10), instances }, options, args.names === true),
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
