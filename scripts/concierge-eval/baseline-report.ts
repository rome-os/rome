// The baseline's report: one table per scenario, a row per configuration,
// with p50/p95 timings over the runs, what the turns cost, the hard checks
// and the judge's scores. docs/concierge-eval.md#baseline

import type { CostSide, RequestCost } from "./cost.js";
import type { Verdict } from "./judge.js";
import type { TaskPath } from "./task-path.js";
import { type TimedTurn, secs, spread } from "./timing.js";

/** One scenario played once under one configuration. */
export interface ScenarioRun {
  id: string;
  row: string;
  /** The owner's language; absent on runs saved before the Chinese scenarios. */
  lang?: "en" | "zh";
  config: string;
  model: string;
  effort: string;
  run: number;
  /** The scenario version the run was played at (BASELINE_VERSION). */
  version?: number;
  chatId: string;
  seconds: number;
  /** From the send to the last relayed result landing, for a task. */
  resultMs: number | null;
  turns: TimedTurn[];
  /** The turns of setup messages, which only prepare the chat: left out of the timings. */
  setupTurnIds?: string[];
  /** Failed hard checks; empty when all passed. */
  notes: string[];
  /** The host's 1-minute load average when the play started and ended. */
  load?: { before: number; after: number };
  /** The scenario's own figures, such as answer lengths. */
  measures?: Record<string, number | null>;
  evidence?: unknown;
  verdict: Verdict | null;
  transcript: string[];
  /** Where a delegated task's time went; absent for the other scenarios. */
  taskPath?: TaskPath | null;
  /** What the request cost, the Concierge's turns apart from its tasks'; absent on runs saved before it was read. */
  cost?: RequestCost | null;
}

const mean = (values: number[]) =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

const p = (values: (number | null)[]) => {
  const s = spread(values);
  return `${secs(s.p50)} / ${secs(s.p95)}`;
};

const fixed = (n: number | null, digits = 1) => (n === null ? "–" : n.toFixed(digits));

const k = (n: number | null) => (n === null ? "–" : `${Math.round(n / 1000)}k`);

/** The summary row of one scenario under one configuration. */
/** The owner's turns of the runs, setup messages left out. */
const guardianTurns = (runs: ScenarioRun[]) =>
  runs.flatMap((r) =>
    r.turns.filter((t) => t.trigger === "guardian" && !r.setupTurnIds?.includes(t.turnId)),
  );

export function configRow(runs: ScenarioRun[]): string {
  const guardian = guardianTurns(runs);
  const system = runs.flatMap((r) =>
    r.row === "checks" ? [] : r.turns.filter((t) => t.trigger === "system"),
  );
  const cold = guardian.filter((t) => t.session === "cold");
  const warm = guardian.filter((t) => t.session === "warm");
  const scores = runs.flatMap((r) => (r.verdict ? [r.verdict.score] : []));
  const passed = runs.filter((r) => failureNotes(r).length === 0).length;
  const cells = [
    runs[0]?.config ?? "",
    String(runs.length),
    p(guardian.map((t) => t.ackMs)),
    p(guardian.map((t) => t.firstSayMs)),
    p(guardian.map((t) => t.durationMs)),
    `${p(cold.map((t) => t.firstSayMs))} (${cold.length})`,
    `${p(warm.map((t) => t.firstSayMs))} (${warm.length})`,
    p(guardian.map((t) => t.startMs)),
    system.length ? p(system.map((t) => t.firstSayMs)) : "–",
    runs.some((r) => r.resultMs !== null) ? p(runs.map((r) => r.resultMs)) : "–",
    fixed(mean(guardian.flatMap((t) => (t.modelCalls === null ? [] : [t.modelCalls])))),
    fixed(mean(guardian.map((t) => t.toolCalls))),
    k(spread(guardian.map((t) => t.contextTokens)).p50),
    k(mean(guardian.map((t) => t.cacheReadTokens))),
    k(mean(guardian.map((t) => t.cacheWriteTokens))),
    `${passed}/${runs.length}`,
    scores.length
      ? `${fixed(mean(scores), 2)} (${Math.min(...scores)}–${Math.max(...scores)})`
      : "–",
  ];
  return `| ${cells.join(" | ")} |`;
}

const HEADER = [
  "Config",
  "Runs",
  "👀/first sign p50/p95 s",
  "First say p50/p95 s",
  "Turn p50/p95 s",
  "First say cold (n)",
  "First say warm (n)",
  "Send→model start p50/p95 s",
  "Relay first say p50/p95 s",
  "Send→result p50/p95 s",
  "Model calls",
  "Tool calls",
  "Context p50",
  "Cache read",
  "Cache write",
  "Checks",
  "Judge mean (range)",
];

/** The kinds of standing-rule notes, by their prefix (baseline-rules.ts). */
const RULE_KINDS = [
  ["rule:", "Rule regressions"],
  ["zh:", "Chinese style"],
  ["drift:", "Length drift"],
  ["effort:", "Effort mismatch"],
  ["card:", "Card use"],
] as const;

const isRuleNote = (note: string) => RULE_KINDS.some(([prefix]) => note.startsWith(prefix));

function failureNotes(run: ScenarioRun) {
  return run.row === "checks" ? run.notes.filter((n) => !isRuleNote(n)) : run.notes;
}

/** Rows answered in the owner's own turn, whose first say is the latency the owner feels. */
const INLINE_ROWS = new Set([
  "chat",
  "simple-qa",
  "quick-lookup",
  "reasoning",
  "recall",
  "multi-turn",
]);

/** One row per configuration over every scenario it played. */
function overview(runs: ScenarioRun[]): string[] {
  const head = [
    "Config",
    "Plays",
    "Checks passed",
    "Rule regressions",
    "Chinese style",
    "Length drift",
    "Judge EN",
    "Judge ZH",
    "Inline first say p50/p95 s",
    "Long-context first say p50/p95 s",
    "Send→task result p50/p95 s",
  ];
  const versions = [...new Set(runs.map((r) => r.version ?? 1))].sort((a, b) => a - b);
  const judged = (rs: ScenarioRun[]) => {
    const scores = rs.flatMap((r) => (r.verdict ? [r.verdict.score] : []));
    return scores.length ? `${fixed(mean(scores), 2)} (${scores.length})` : "–";
  };
  const notesOf = (rs: ScenarioRun[], prefix: string) =>
    rs.reduce((n, r) => n + r.notes.filter((note) => note.startsWith(prefix)).length, 0);
  const rows = configGroups(runs).map(({ label, runs: rs }) => {
    const passed = rs.filter((r) => r.notes.every(isRuleNote)).length;
    // A play that handed work to a task is no inline answer, whatever its row.
    const inline = guardianTurns(
      rs.filter(
        (r) => INLINE_ROWS.has(r.row) && !r.turns.some((t) => (t.tools.chat_start ?? 0) > 0),
      ),
    );
    const long = guardianTurns(rs.filter((r) => r.row === "long-context"));
    const tasks = rs.filter((r) => r.resultMs !== null);
    return `| ${[
      label,
      String(rs.length),
      `${passed}/${rs.length}`,
      String(notesOf(rs, "rule:")),
      String(notesOf(rs, "zh:")),
      String(notesOf(rs, "drift:")),
      judged(rs.filter((r) => (r.lang ?? "en") === "en")),
      judged(rs.filter((r) => r.lang === "zh")),
      p(inline.map((t) => t.firstSayMs)),
      long.length ? p(long.map((t) => t.firstSayMs)) : "–",
      tasks.length ? p(tasks.map((r) => r.resultMs)) : "–",
    ].join(" | ")} |`;
  });
  return [
    "## Overview",
    "",
    "Checks passed counts plays whose scenario checks all passed; the standing rules are counted in their own columns. Judge columns give the mean score and the number of scores. Inline first say leaves out plays that handed work to a task.",
    "",
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...rows,
    ...(versions.length > 1
      ? [
          "",
          `⚠️ The runs span scenario versions ${versions.join(", ")}: compare rows of one version only.`,
        ]
      : []),
    "",
  ];
}

/** Every standing-rule note, by kind, with the play it came from. */
function ruleNotes(runs: ScenarioRun[]): string[] {
  const out: string[] = [];
  for (const [prefix, title] of RULE_KINDS) {
    const hits = runs.flatMap((r) =>
      r.notes
        .filter((note) => note.startsWith(prefix))
        .map((note) => `- ${r.config} r${r.run} ${r.id}: ${note.slice(prefix.length).trim()}`),
    );
    if (hits.length) out.push(`## ${title}`, "", ...hits.sort(), "");
  }
  return out;
}

/** The scenario's own figures for each play. */
function measuresTable(runs: ScenarioRun[]): string[] {
  const keys = [...new Set(runs.flatMap((r) => Object.keys(r.measures ?? {})))];
  return [
    "Figures:",
    "",
    `| Config | Run | ${keys.join(" | ")} |`,
    `|---|---|${keys.map(() => "---").join("|")}|`,
    ...runs.map(
      (r) =>
        `| ${r.config} | ${r.run} | ${keys.map((key) => String(r.measures?.[key] ?? "–")).join(" | ")} |`,
    ),
  ];
}

export function baselineMarkdown(runs: ScenarioRun[]): string {
  const ordinary = runs.filter((r) => r.row !== "checks");
  const out = [
    "# Concierge baseline",
    "",
    "Guardian turns only, unless the column names a relay, and without the setup messages that preload a chat. Times from the owner's send. Runs are scenario plays; p95 over few runs is the max.",
    "",
    ...(ordinary.length < runs.length
      ? [
          "The overview excludes follow-up scenarios, as does the cost summary. Their own tables show costs and count actions only, not answer accuracy.",
          "",
        ]
      : []),
    ...(ordinary.length ? overview(ordinary) : []),
    ...costOverview(runs),
    ...ruleNotes(runs),
    ...cardUse(ordinary),
  ];
  const scenarios = [...new Set(runs.map((r) => r.id))];
  for (const id of scenarios) {
    const ofScenario = runs.filter((r) => r.id === id);
    out.push(`## ${id} (${ofScenario[0]?.row})`, "");
    out.push(`| ${HEADER.join(" | ")} |`, `|${HEADER.map(() => "---").join("|")}|`);
    // Runs of one scenario at different versions are never pooled: each
    // version gets its own rows, labelled, and the table says so.
    const versions = [...new Set(ofScenario.map((r) => r.version ?? 1))].sort((a, b) => a - b);
    const groups = [...new Set(ofScenario.map((r) => `${r.config}\u0000${r.version ?? 1}`))].sort();
    for (const group of groups) {
      const [config, version] = group.split("\u0000");
      const rows = ofScenario.filter(
        (r) => r.config === config && String(r.version ?? 1) === version,
      );
      const row = configRow(rows);
      out.push(
        versions.length > 1 ? row.replace(`| ${config} |`, `| ${config} (v${version}) |`) : row,
      );
    }
    if (versions.length > 1) {
      out.push(
        "",
        `⚠️ This scenario changed between runs (versions ${versions.join(", ")}): compare rows of one version only.`,
      );
    }
    if (ofScenario.some((r) => r.row === "checks"))
      out.push(
        "",
        "Action checks only. Compare the promised time, the query results and the replies with the saved schedule and readings before counting a useful follow-up.",
      );
    const measured = ofScenario.filter((r) => r.measures);
    if (measured.length) out.push("", ...measuresTable(measured));
    const paths = ofScenario.filter((r) => r.taskPath);
    if (paths.length) out.push("", ...taskPathTable(paths));
    const costed = ofScenario.filter((r) => r.cost);
    if (costed.length) out.push("", ...costTable(costed));
    const failed = ofScenario.filter((r) => failureNotes(r).length);
    if (failed.length) {
      out.push("", "Failed checks:");
      for (const r of failed) out.push(`- ${r.config} r${r.run}: ${failureNotes(r).join("; ")}`);
    }
    const low = ofScenario.filter((r) => r.verdict && r.verdict.score <= 3);
    if (low.length) {
      out.push("", "Low scores:");
      for (const r of low)
        out.push(`- ${r.config} r${r.run} (${r.verdict?.score}): ${r.verdict?.why}`);
    }
    out.push("");
  }
  return out.join("\n");
}

/**
 * How often each configuration showed a card, by whether the scenario expects
 * one: the `cards` row should, the chat and simple-question rows never, and
 * the rest may. Runs from before cards were counted are left out.
 */
export function cardUse(runs: ScenarioRun[]): string[] {
  const counted = runs.filter((r) => typeof r.measures?.cards === "number");
  if (!counted.length) return [];
  const expect = (r: ScenarioRun) =>
    r.row === "cards" ? "should" : r.row === "chat" || r.row === "simple-qa" ? "never" : "may";
  const rate = (rs: ScenarioRun[]) =>
    rs.length ? `${rs.filter((r) => (r.measures?.cards ?? 0) > 0).length}/${rs.length}` : "–";
  const out = [
    "## Card use",
    "",
    "Runs that showed at least one card, by what the scenario expects.",
    "",
    "| Config | Should card | Never | May |",
    "|---|---|---|---|",
  ];
  for (const config of [...new Set(counted.map((r) => r.config))].sort()) {
    const ofConfig = counted.filter((r) => r.config === config);
    const by = (e: string) => rate(ofConfig.filter((r) => expect(r) === e));
    out.push(`| ${config} | ${by("should")} | ${by("never")} | ${by("may")} |`);
  }
  out.push("");
  return out;
}

/** The task path of each run: where a delegated task's time went, in seconds. */
function taskPathTable(runs: ScenarioRun[]): string[] {
  const head = [
    "Config",
    "Run",
    "Send→chat_start",
    "→task turn starts",
    "Task open",
    "Task model",
    "Task turns (n)",
    "Subagent calls",
    "Read/Grep/Glob",
    "Task end→relay turn",
    "Relay first say",
    "Send→result",
  ];
  const rows = runs.map((r) => {
    const t = r.taskPath as TaskPath;
    const calls = t.subagentCalls
      .map((c) => `${c.agent ?? c.tool} ${c.model ?? "?"} ${secs(c.ms)}s${c.parallel ? " ∥" : ""}`)
      .join("; ");
    return `| ${[
      r.config,
      String(r.run),
      secs(t.toChatStartMs),
      secs(t.taskStartGapMs),
      secs(t.taskOpenMs),
      t.taskModel ?? "?",
      `${secs(t.taskTurnsMs)} (${t.taskTurns})`,
      calls || "none",
      String(t.readCalls),
      secs(t.relayWaitMs),
      secs(t.relayFirstSayMs),
      secs(r.resultMs),
    ].join(" | ")} |`;
  });
  return [
    "Task path (s):",
    "",
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...rows,
  ];
}

/**
 * The configurations of `runs`, each with its runs. Runs of a changed
 * scenario never pool: a configuration gets a group per scenario version,
 * labelled when there is more than one.
 */
function configGroups(runs: ScenarioRun[]): { label: string; runs: ScenarioRun[] }[] {
  const version = (r: ScenarioRun) => r.version ?? 1;
  const versions = new Set(runs.map(version));
  const groups = [...new Set(runs.map((r) => `${r.config}\u0000${version(r)}`))].sort();
  return groups.map((group) => {
    const [config, v] = group.split("\u0000") as [string, string];
    return {
      label: versions.size > 1 ? `${config} (v${v})` : config,
      runs: runs.filter((r) => r.config === config && String(version(r)) === v),
    };
  });
}

const usd = (n: number | null) => (n === null ? "–" : `$${n.toFixed(4)}`);

/** Tokens in thousands, with a decimal below ten thousand. */
const tok = (n: number | null) =>
  n === null ? "–" : n < 10_000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;

/** The mean of `pick` over the runs that have it. */
const meanOf = (runs: ScenarioRun[], pick: (cost: RequestCost) => number | null | undefined) =>
  mean(
    runs.flatMap((r) => {
      const value = r.cost ? pick(r.cost) : null;
      return typeof value === "number" ? [value] : [];
    }),
  );

/** The mean model calls per timed Concierge turn of `trigger`, setup turns left out. */
function callsPerTurn(runs: ScenarioRun[], trigger: "guardian" | "system"): number | null {
  return mean(
    runs.flatMap((r) =>
      r.turns
        .filter((t) => t.trigger === trigger && !r.setupTurnIds?.includes(t.turnId))
        .flatMap((t) => (t.modelCalls === null ? [] : [t.modelCalls])),
    ),
  );
}

/** Timed Concierge turns that opened their session, of all timed turns, setup turns left out. */
function coldShare(runs: ScenarioRun[]): string {
  const timed = runs.flatMap((r) => r.turns.filter((t) => !r.setupTurnIds?.includes(t.turnId)));
  if (!timed.length) return "–";
  const cold = timed.filter((t) => t.session === "cold").length;
  return `${Math.round((100 * cold) / timed.length)}% (${cold}/${timed.length})`;
}

/** The three waits of a delegated request: until the task works, until the relay starts, until it speaks. */
function relayWaits(runs: ScenarioRun[]): string[] {
  const paths = runs.flatMap((r) => (r.taskPath ? [r.taskPath] : []));
  if (!paths.length) return ["–", "–", "–"];
  return [
    p(
      paths.map((t) =>
        t.toChatStartMs === null || t.taskStartGapMs === null
          ? null
          : t.toChatStartMs + t.taskStartGapMs,
      ),
    ),
    p(paths.map((t) => t.relayWaitMs)),
    // Plays saved before the relay fix may hold a negative time: none.
    p(
      paths.map((t) =>
        t.relayFirstSayMs !== null && t.relayFirstSayMs >= 0 ? t.relayFirstSayMs : null,
      ),
    ),
  ];
}

/**
 * Per play, one row per configuration: what the Concierge's own turns and
 * its task chats cost, the Concierge's model calls, the waits a delegated
 * request adds, and how many turns started cold. Then each configuration's
 * tokens and dollars by kind. docs/concierge-eval.md#cost-per-play
 */
export function costOverview(runs: ScenarioRun[]): string[] {
  const costed = runs.filter((r) => r.cost && r.row !== "checks");
  if (!costed.length) return [];
  const head = [
    "Config",
    "Plays",
    "Concierge $/play",
    "Task $/play",
    "Total $/play",
    "Concierge share",
    "Concierge calls/play",
    "Calls/owner turn",
    "Calls/relay turn",
    "Send→task works p50/p95 s",
    "Task end→relay p50/p95 s",
    "Relay→first say p50/p95 s",
    "Cold turns",
  ];
  const groups = configGroups(costed);
  const rows = groups.map(({ label, runs: rs }) => {
    // Every dollar column and the share come from the same plays: those whose
    // every turn was priced.
    const priced = pricedOf(rs);
    const concierge = meanOf(priced, (c) => c.concierge.usd?.total);
    const total = meanOf(priced, (c) => c.total.usd?.total);
    return `| ${[
      label,
      priced.length === rs.length ? String(rs.length) : `${rs.length} (${priced.length} priced)`,
      usd(concierge),
      usd(meanOf(priced, (c) => c.task.usd?.total)),
      usd(total),
      concierge !== null && total ? `${Math.round((100 * concierge) / total)}%` : "–",
      fixed(meanOf(rs, (c) => c.concierge.calls)),
      fixed(callsPerTurn(rs, "guardian"), 2),
      fixed(callsPerTurn(rs, "system"), 2),
      ...relayWaits(rs),
      coldShare(rs),
    ].join(" | ")} |`;
  });
  const out = [
    "## Cost per play",
    "",
    "A play is one scenario: most send one owner message, some several. The setup messages that preload a chat are left out. Dollars are each turn's own estimate, split by token kind at Rome's rates (provider-accounting.ts). Concierge counts the Concierge chat's own model turns, Task the task chats it started, subagents included. Calls per turn count the timed turns' model calls. The waits are over the plays that started a task: from the send until the task chat's turn starts, from the task's end until the Concierge's relay turn starts, and from that start until the relay's first message. Cold turns opened their session.",
    "",
    `| ${head.join(" | ")} |`,
    `|${head.map(() => "---").join("|")}|`,
    ...rows,
    "",
  ];
  for (const { label, runs: rs } of groups) {
    out.push(...sideTable(label, rs), "");
  }
  return out;
}

/** The plays whose every model turn was priced, so their sides and total add up. */
const pricedOf = (runs: ScenarioRun[]) => runs.filter((r) => r.cost?.total.usd);

/** One configuration's mean tokens and dollars per play by kind, for the Concierge, its tasks and both. */
function sideTable(label: string, runs: ScenarioRun[]): string[] {
  const sides = ["concierge", "task", "total"] as const;
  const kinds = [
    ["input", "Input"],
    ["cacheRead", "Cache read"],
    ["cacheWrite", "Cache write"],
    ["output", "Output"],
  ] as const;
  const priced = pricedOf(runs);
  const cell = (pick: (side: CostSide) => number | null | undefined, of = runs) =>
    sides.map((name) => meanOf(of, (c) => pick(c[name])));
  const row = (title: string, values: (number | null)[], format: (n: number | null) => string) =>
    `| ${title} | ${values.map(format).join(" | ")} |`;
  return [
    priced.length === runs.length
      ? `${label}, mean per play over ${runs.length} plays:`
      : `${label}, mean per play over ${runs.length} plays, dollars over the ${priced.length} priced:`,
    "",
    "| | Concierge | Task chats | Total |",
    "|---|---|---|---|",
    ...kinds.map(([kind, title]) =>
      row(
        `${title} tok`,
        cell((s) => s.tokens[kind]),
        tok,
      ),
    ),
    ...kinds.map(([kind, title]) =>
      row(
        `${title} $`,
        cell((s) => s.usd?.[kind], priced),
        usd,
      ),
    ),
    row(
      "Total $",
      cell((s) => s.usd?.total, priced),
      usd,
    ),
    row(
      "Model turns",
      cell((s) => s.turns),
      (n) => fixed(n),
    ),
    row(
      "Model calls",
      cell((s) => s.calls),
      (n) => fixed(n),
    ),
  ];
}

/** Each run's cost, for one scenario. */
function costTable(runs: ScenarioRun[]): string[] {
  const head = [
    "Config",
    "Run",
    "Concierge $",
    "Task $",
    "Total $",
    "Concierge in / cache read / cache write / out",
    "Task in / cache read / cache write / out",
    "Concierge turns / calls",
    "Models",
  ];
  const toks = (side: CostSide) =>
    [side.tokens.input, side.tokens.cacheRead, side.tokens.cacheWrite, side.tokens.output]
      .map(tok)
      .join(" / ");
  const rows = runs.map((r) => {
    const c = r.cost as RequestCost;
    return `| ${[
      r.config,
      String(r.run),
      usd(c.concierge.usd?.total ?? null),
      usd(c.task.usd?.total ?? null),
      usd(c.total.usd?.total ?? null),
      toks(c.concierge),
      toks(c.task),
      `${c.concierge.turns} / ${c.concierge.calls}`,
      c.models.join(", "),
    ].join(" | ")} |`;
  });
  return ["Cost:", "", `| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows];
}
