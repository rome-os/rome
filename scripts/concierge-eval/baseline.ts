// pnpm concierge:baseline — times the Concierge and scores its answers on the
// baseline scenarios, for one model and effort per run, so configurations can
// be compared on latency and quality. docs/concierge-eval.md#baseline

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Api, type ChatMessage, type PendingCheck, type TaskDto } from "./api.js";
import { type ScenarioContext, type Woke, standingRules } from "./baseline-checks.js";
import { conclusionIn } from "./baseline-rules.js";
import {
  BASELINE_SCENARIOS,
  BASELINE_VERSION,
  type BaselineScenario,
  type CheckInput,
} from "./baseline-scenarios.js";
import { baselineMarkdown, type ScenarioRun } from "./baseline-report.js";
import {
  UnexpectedTask,
  queriedBeforeReply,
  assertCheckBatch,
  clearChecks,
  unexpectedCard,
  waitForWake,
} from "./check-lifecycle.js";
import { type RequestCost, costGap, readCostRows, requestCost } from "./cost.js";
import { drive } from "./drive.js";
import { checkMeaning, replaceMeaningNotes, type CheckEvidence } from "./check-meaning.js";
import { askJudge, judge, type Verdict } from "./judge.js";
import { Stack, checkSnapshotName, sleep } from "./stack.js";
import { type TaskPath, readSpans, taskPath } from "./task-path.js";
import { type TimedTurn, timedTurns } from "./timing.js";
import { cardTextOf, textOf, transcriptOf } from "./transcript.js";

const MAX_WAKE_WAIT_MS = 3 * 3_600_000;

const USAGE = `pnpm concierge:baseline --config <label> --model <selection id> --effort <low|medium|high|xhigh> [--runs N]
pnpm concierge:baseline --report
pnpm concierge:baseline --rejudge id,id   score the saved runs of these scenarios again, by their current rubric

Options:
  --only id,id         play selected scenarios; name checks explicitly on a disposable stack
  --concurrency N      scenarios played at once (default 1: timings stay clean)
  --max-load N         wait before each scenario until the 1-minute load average is below N
  --name <snapshot>    restore this snapshot before each run (pnpm concierge:eval --snapshot)
  --no-restore         keep the stack as it is between runs
  --keep-memory        let each scenario see the memory earlier ones saved (by default
                       the snapshot's memory is put back before each scenario)
  --no-judge           skip the judge's scores
  --judge-model <m>    the judge's model (default claude-opus-5-5) at --judge-effort (default high)
  --container, --base-url, --user, --out, --timeout: as pnpm concierge:eval`;

const SLUG = execFileSync("bash", [join("scripts", "worktree-slug.sh")], {
  encoding: "utf8",
}).trim();

const { values: args } = parseArgs({
  options: {
    config: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    runs: { type: "string", default: "1" },
    only: { type: "string" },
    concurrency: { type: "string", default: "1" },
    "max-load": { type: "string" },
    name: { type: "string", default: "frozen" },
    "no-restore": { type: "boolean" },
    "no-judge": { type: "boolean" },
    "keep-memory": { type: "boolean" },
    "judge-model": { type: "string", default: "claude-opus-5-5" },
    "judge-effort": { type: "string", default: "high" },
    report: { type: "boolean" },
    rejudge: { type: "string" },
    container: { type: "string", default: `${SLUG}-rome-1` },
    "base-url": {
      type: "string",
      default: process.env.ROME_URL ?? `http://${SLUG}.rome.localhost:3000`,
    },
    user: { type: "string", default: "dev" },
    out: { type: "string", default: ".concierge-eval/baseline" },
    timeout: { type: "string", default: "25" },
    obs: {
      type: "string",
      default: process.env.ROME_OBS_QUERY_URL ?? "http://clickhouse.rome.localhost:3000",
    },
    help: { type: "boolean" },
  },
});

const stack = new Stack({ container: args.container, baseUrl: args["base-url"] });

/** The snapshot's memory notes the judge may hold answers against, read once. */
let memoryNotes: string | null = null;
function snapshotMemory(): string {
  memoryNotes ??= (() => {
    try {
      const notes = stack.memoryFacts(args.name);
      return notes.length > 12_000 ? `${notes.slice(0, 12_000)}\n…` : notes;
    } catch {
      return "";
    }
  })();
  return memoryNotes;
}

/** The stack's log lines since `sinceIso`. */
function logsSince(sinceIso: string): string {
  return execFileSync("docker", ["logs", "--since", sinceIso, args.container], {
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Where a turn's first message landed, epoch ms, from its log line's time. */
const firstSayAt = (t: TimedTurn) =>
  t.firstSayMs === null ? null : Date.parse(t.at) - t.durationMs + t.firstSayMs;

/** Waits until the machine's 1-minute load is under `--max-load`, so a busy host skews no timing. */
async function belowMaxLoad(id: string): Promise<void> {
  const max = Number(args["max-load"]);
  if (!max) return;
  let waited = 0;
  while ((loadavg()[0] as number) >= max) {
    if (waited % 60_000 === 0) {
      console.log(`[${id}] waiting: load ${(loadavg()[0] as number).toFixed(1)} >= ${max}`);
    }
    await sleep(10_000);
    waited += 10_000;
  }
  if (waited) console.log(`[${id}] load fell below ${max} after ${waited / 1000}s`);
}

/** The conclusion each ended task chat's final answer wrote, for the tasks that wrote one. */
async function conclusionsOf(api: Api, tasks: TaskDto[]): Promise<string[]> {
  const found: string[] = [];
  for (const task of tasks) {
    if (task.status !== "ended" || !task.chat?.id) continue;
    const answers = (await api.messages(task.chat.id))
      .filter((message) => message.role === "assistant")
      .map(textOf)
      .filter(Boolean);
    const conclusion = conclusionIn(answers.at(-1) ?? "");
    if (conclusion) found.push(conclusion);
  }
  return found;
}

function extractMeaning(e: CheckEvidence) {
  return checkMeaning(
    e,
    args["no-judge"]
      ? undefined
      : (prompt) =>
          askJudge(prompt, {
            model: args["judge-model"] as string,
            effort: args["judge-effort"] as string,
            maxTurns: 1,
            textOnly: true,
          }),
  );
}

async function playScenario(
  api: Api,
  scenario: BaselineScenario,
  run: number,
): Promise<ScenarioRun> {
  const config = args.config as string;
  const log = (line: string) => console.log(`[${config} r${run} ${scenario.id}] ${line}`);
  const chat = await api.createTopicChat(`baseline ${config} r${run} ${scenario.id}`);
  await api.setModel(chat.id, args.model as string);
  log(`chat ${chat.id}`);
  const context: ScenarioContext = {
    api,
    chatId: chat.id,
    startedAt: Date.now(),
    log,
    timezone: "UTC",
  };
  let failure: string | null = null;
  let vars: Record<string, string> | undefined;
  if (scenario.prepare) {
    context.timezone = await api.timezone();
    vars = await scenario.prepare(context);
  }
  const steps = vars
    ? scenario.steps.map((step) => ({
        ...step,
        text: step.text.replace(/\{(\w+)\}/g, (key, name) => vars[name] ?? key),
      }))
    : scenario.steps;
  const checks: PendingCheck[][] = [];
  const observedAt: number[] = [];
  let originalDeleted = false;
  // From here the owner sends: the chat's setup is no time they wait.
  const startedAtIso = new Date(Date.now() - 1000).toISOString();
  const startedAt = Date.now();
  const driven = await drive(
    api,
    chat.id,
    {
      id: scenario.id,
      about: scenario.about,
      steps,
      cards: "first",
      approvals: scenario.row === "checks" ? "reject" : "approve",
      expect: { endReason: "done" },
    },
    {
      settleMs: 20_000,
      timeoutMs: Number(args.timeout) * 60_000,
      pollMs: 1000,
      log,
      effort: args.effort,
      afterStep:
        scenario.row === "checks"
          ? async () => {
              const snapshot = await api.observeChecks(chat.id, checks[0]?.[0]?.id);
              checks.push(snapshot.checks);
              originalDeleted = snapshot.originalDeleted;
              observedAt.push(Date.now());
            }
          : undefined,
    },
  ).catch((error: unknown) => {
    failure = error instanceof Error ? error.message : String(error);
    log(`failed: ${failure}`);
    return { outcomes: [], tasks: [], timedOut: true };
  });
  let beforeWake: ChatMessage[] | undefined;
  let afterWake: ChatMessage[] | undefined;
  let woke: (Woke & { at: number }) | null = null;
  if (scenario.row === "checks") {
    try {
      if (driven.timedOut) throw new Error(failure ?? "Check scenario timed out in " + chat.id);
      beforeWake = await api.messages(chat.id);
      if (scenario.wake && !failure) {
        woke = await awaitWake(context, checks[0] ?? [], scenario.wake.before, beforeWake);
        afterWake = await api.messages(chat.id);
      }
    } finally {
      const { left, tasks } = await clearChecks(api, chat.id, checks.flat());
      if (woke && left.length) woke.missed ??= "check left pending after wake-up";
      if (woke && tasks.length) woke.missed ??= "the check started a task";
    }
  }
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  // The last turn's log line follows its end by a moment.
  await sleep(1500);
  const turns = timedTurns(logsSince(startedAtIso)).filter((t) => t.chatId === chat.id);

  const stepped = beforeWake ?? (await api.messages(chat.id));
  const messages = afterWake ?? stepped;
  // The steps are checked by what was said before any wake-up, and the judge reads it all.
  const { saidAfter, cardsAfter, reactions, connectsAfter } = transcriptOf(stepped);
  const { lines } = transcriptOf(messages);
  // A pasted preload would bury the answers the judge scores, so a setup
  // message is cut short; every other line, each answer included, stays whole.
  const setupLines = new Set(
    scenario.steps.filter((step) => step.setup).map((step) => `OWNER: ${step.text.trim()}`),
  );
  const transcript = lines.map((line) =>
    setupLines.has(line)
      ? `${line.slice(0, 600)} …[${line.length - 600} more characters of the pasted text]`
      : line,
  );
  const observed = checks[0]?.[0];
  const evidence: CheckEvidence | undefined =
    scenario.row === "checks" && observed?.at && saidAfter[0]?.length
      ? {
          first: saidAfter[0][0] ?? "",
          timezone: context.timezone,
          createdAt: observed.createdAt ?? startedAt,
          due: observed.at,
          wake:
            scenario.wake && woke?.said.length
              ? { text: woke.said[0] ?? "", expected: scenario.wake.before ? "fresh" : "stale" }
              : undefined,
        }
      : undefined;
  const guardian = turns.filter((t) => t.trigger === "guardian");
  const input: CheckInput = {
    steps: scenario.steps.map((_, i) => guardian[i] ?? null),
    turns,
    saidAfter,
    cardsAfter,
    connectsAfter,
    reactions,
    said: saidAfter.flat(),
    shown: [...saidAfter.flat(), ...cardsAfter.flat()],
    tasks: driven.tasks,
    conclusions: await conclusionsOf(api, driven.tasks),
    checks,
    observedAt,
    originalDeleted,
    clock: { startedAt, timezone: context.timezone },
    woke,
  };
  let wakeReply: TimedTurn | undefined;
  if (woke && !woke.missed) {
    const wokeTurns = turns.filter((t) => t.trigger === "system" && Date.parse(t.at) >= woke.at);
    wakeReply = wokeTurns.find((t) => t.firstSayMs !== null);
    if (!wokeTurns.length || wokeTurns.some((t) => t.failed))
      woke.missed = "missing or failed wake turn";
    for (const t of wokeTurns) {
      for (const [tool, n] of Object.entries(t.tools))
        woke.tools[tool] = (woke.tools[tool] ?? 0) + n;
    }
  }
  const notes = [...scenario.check(input), ...standingRules(scenario, input)];
  if (scenario.row === "checks" && (stepped.some(unexpectedCard) || messages.some(unexpectedCard)))
    notes.push("unexpected question, approval or connection card");
  const setupTurnIds = scenario.steps.flatMap((step, i) =>
    step.setup && input.steps[i] ? [input.steps[i].turnId] : [],
  );
  if (driven.timedOut) notes.push("timed out before the chat was quiet");
  if (failure) notes.push(`the driver failed: ${failure}`);
  // A Concierge chat runs at its own effort, not the one a message asks
  // for, so a run labelled with another effort measured something else.
  const ranAt = [...new Set(guardian.map((t) => t.effort ?? "default"))];
  if (ranAt.some((effort) => effort !== args.effort)) {
    notes.push(`effort: ran at ${ranAt.join(", ")}, labelled ${args.effort}`);
  }

  // The owner waits from the send for the relayed result of a task.
  const relayed = turns
    .filter((t) => t.trigger === "system")
    .map(firstSayAt)
    .filter((at): at is number => at !== null);
  const resultMs =
    scenario.row !== "checks" && relayed.length ? Math.max(...relayed) - startedAt : null;

  const meaning = evidence ? await extractMeaning(evidence) : undefined;
  if (meaning) notes.push(...meaning.notes);
  let verdict: Verdict | null = null;
  if ((scenario.row !== "checks" || !failure) && !args["no-judge"]) {
    verdict = await judge(scenario.rubric, transcript.join("\n\n"), {
      memory: scenario.row === "checks" ? "" : snapshotMemory(),
      textOnly: scenario.row === "checks",
      model: args["judge-model"] as string,
      effort: args["judge-effort"] as string,
    }).catch((error: unknown) => {
      log(`judge failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    });
  }
  // From the stack's traces, once its spans reached rome-obs, which exports
  // them in batches: a delegated task's time, split by where it went, and
  // what the whole request cost, the Concierge's turns apart from its tasks'.
  // A failed lookup leaves both unknown rather than taking the play for one
  // with no tasks, and never costs the run its other plays.
  let taskIds: string[] | null = null;
  try {
    taskIds = taskChatsOf(chat.id);
  } catch (error) {
    log(`task lookup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const firstTask = taskIds?.[0];
  await sleep(10_000);
  let path: TaskPath | null = null;
  if (firstTask && turns.some((t) => (t.tools.chat_start ?? 0) > 0)) {
    path = await readSpans(args.obs as string, [chat.id, firstTask], startedAtIso)
      .then((rows) => taskPath(rows, chat.id, firstTask, startedAt))
      .catch((error: unknown) => {
        log(`task path failed: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
  }
  const tasks = taskIds;
  // A play that never finished would read as a cheaper one.
  const cost: RequestCost | null =
    !tasks || driven.timedOut || failure
      ? null
      : await readCostRows(args.obs as string, [chat.id, ...tasks], startedAtIso)
          .then((rows) => {
            const gap = costGap(
              rows,
              chat.id,
              tasks,
              turns.map((t) => t.turnId),
              setupTurnIds,
            );
            if (gap) {
              log(`cost unknown: ${gap}`);
              return null;
            }
            return requestCost(rows, chat.id, tasks, setupTurnIds);
          })
          .catch((error: unknown) => {
            log(`cost failed: ${error instanceof Error ? error.message : String(error)}`);
            return null;
          });
  if (woke && !woke.missed) {
    const expected = evidence?.wake?.expected;
    const verified =
      wakeReply &&
      expected &&
      (await api
        .turnTrace(chat.id, wakeReply.turnId)
        .then((trace) => queriedBeforeReply(trace, expected))
        .catch(() => false));
    if (!verified) notes.push("review: unverified wake query");
  }
  const usd = (n: number | undefined) => (n === undefined ? "?" : `$${n.toFixed(3)}`);
  log(
    `checks ${notes.length ? notes.join("; ") : "ok"}; score ${verdict?.score ?? "-"}; cost ${usd(cost?.concierge.usd?.total)} Concierge + ${usd(cost?.task.usd?.total)} tasks`,
  );
  return {
    id: scenario.id,
    row: scenario.row,
    lang: scenario.lang,
    config,
    model: args.model as string,
    effort: args.effort as string,
    run,
    chatId: chat.id,
    seconds,
    resultMs,
    turns,
    setupTurnIds,
    notes,
    // Every scenario counts its cards, so the rate shows where none is expected too.
    measures: {
      cards: cardsAfter.flat().length,
      ...scenario.measure?.(input),
      ...(checks.length
        ? {
            checkMin: observed?.at
              ? Math.round((observed.at - (observed.createdAt ?? startedAt)) / 60000)
              : null,
          }
        : {}),
    },
    evidence,
    meaning,
    verdict,
    transcript,
    taskPath: path,
    cost,
  };
}

/**
 * Waits for the chat's first timed check to come due, runs `before` a minute
 * ahead of it, then waits until the woken turns are done and the chat is
 * quiet: what the Concierge said after `stepped`, the messages before it.
 */
async function awaitWake(
  context: ScenarioContext,
  pending: PendingCheck[],
  before: ((context: ScenarioContext) => Promise<void>) | undefined,
  stepped: ChatMessage[],
): Promise<Woke & { at: number }> {
  const { api, chatId, log } = context;
  const missed = (why: string) => ({ said: [], tools: {}, missed: why, at: Date.now() });
  const check = pending.length === 1 ? pending[0] : undefined;
  if (
    !check?.at ||
    check.waitingFor !== null ||
    check.taskId !== null ||
    !check.oneOff ||
    check.recurring
  )
    return missed("no timed check pending");
  const due = check.at;
  if (due <= Date.now()) throw new Error("Check already due before wake observation: " + check.id);
  if (due - Date.now() > MAX_WAKE_WAIT_MS) {
    return missed(`due in ${Math.round((due - Date.now()) / 60_000)} min, past the wait`);
  }
  log(`waiting for the check "${check.name}" due ${new Date(due).toISOString()}`);
  await sleep(Math.max(0, due - 60_000 - Date.now()));
  await before?.(context);
  if (before && Date.now() >= due) throw new Error("Readings arrived too late for " + check.id);
  await sleep(Math.max(0, due - Date.now()) + 5_000);
  const problem = await waitForWake(api, chatId, check.id);
  if (problem) return missed(problem);
  const seen = new Set(stepped.map((m) => m.id));
  const answers = (await api.messages(chatId)).filter(
    (m) => !seen.has(m.id) && m.role === "assistant" && (textOf(m) || cardTextOf(m) !== null),
  );
  if (answers.some((m) => cardTextOf(m) !== null || !(Date.parse(m.createdAt) >= due)))
    return missed("unexpected card or early answer");
  const said = answers.map(textOf);
  log(`the check woke: ${said.length} message(s)`);
  return { said, tools: {}, missed: null, at: due };
}

/** The task chats the chat started, oldest first. */
function taskChatsOf(chatId: string): string[] {
  const [tasks] = stack.query<{ session_id: string }>([
    {
      sql: "SELECT t.session_id FROM task_chats t JOIN rome_sessions s ON s.id = t.session_id WHERE t.concierge_chat_id = ? ORDER BY s.created_at",
      params: [chatId],
    },
  ]);
  return (tasks ?? []).map((task) => task.session_id);
}

async function pool<T, R>(items: T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, size) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await work(items[i] as T);
    }
  });
  await Promise.all(lanes);
  return results;
}

function readRuns(): ScenarioRun[] {
  if (!existsSync(args.out)) return [];
  const runs: ScenarioRun[] = [];
  for (const config of readdirSync(args.out)) {
    const dir = join(args.out, config);
    if (!config.match(/^[\w.-]+$/) || !statSync(dir).isDirectory()) continue;
    for (const file of readdirSync(dir).filter((f) => /^run-\d+\.json$/.test(f))) {
      const saved = JSON.parse(readFileSync(join(dir, file), "utf8")) as {
        version?: number;
        scenarios: ScenarioRun[];
      };
      // Each run keeps the scenario version it was played at, so the report
      // never pools runs of a scenario that changed in between.
      runs.push(...saved.scenarios.map((s) => ({ ...s, version: saved.version ?? 1 })));
    }
  }
  return runs;
}

/** Scores the saved runs of `ids` again, by their scenarios' current rubric. */
async function rejudge(ids: string[]): Promise<void> {
  for (const config of readdirSync(args.out)) {
    const dir = join(args.out, config);
    if (!/^[\w.-]+$/.test(config) || !statSync(dir).isDirectory()) continue;
    for (const file of readdirSync(dir).filter((f) => /^run-\d+\.json$/.test(f))) {
      const path = join(dir, file);
      const saved = JSON.parse(readFileSync(path, "utf8")) as { scenarios: ScenarioRun[] };
      for (const run of saved.scenarios.filter((r) => ids.includes(r.id))) {
        const scenario = BASELINE_SCENARIOS.find((s) => s.id === run.id);
        if (!scenario || (run.row === "checks" && !run.transcript.length)) continue;
        if (run.evidence) {
          run.meaning = await extractMeaning(run.evidence);
          run.notes = replaceMeaningNotes(run.notes, run.meaning.notes);
        }
        run.verdict = await judge(scenario.rubric, run.transcript.join("\n\n"), {
          memory: scenario.row === "checks" ? "" : snapshotMemory(),
          textOnly: scenario.row === "checks",
          model: args["judge-model"] as string,
          effort: args["judge-effort"] as string,
        }).catch((error: unknown) => {
          // A failed judge keeps the score the run had.
          console.warn(
            `${config} ${file} ${run.id}: judge failed, score kept: ${error instanceof Error ? error.message : String(error)}`,
          );
          return run.verdict;
        });
        console.log(`${config} ${file} ${run.id}: ${run.verdict?.score ?? "-"}`);
      }
      writeFileSync(path, JSON.stringify(saved, null, 2));
    }
  }
  writeReport();
}

function writeReport(): void {
  const md = baselineMarkdown(readRuns());
  const file = join(args.out, "report.md");
  writeFileSync(file, md);
  console.log(md);
  console.log(`wrote ${file}`);
}

async function main(): Promise<void> {
  if (args.help) return void console.log(USAGE);
  if (args.report) return writeReport();
  if (args.rejudge) return rejudge(args.rejudge.split(",").map((s) => s.trim()));
  const config = args.config;
  if (!config || !/^[\w.-]+$/.test(config) || !args.model || !args.effort) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  checkSnapshotName(args.name);
  const only = args.only?.split(",").map((s) => s.trim());
  const scenarios = BASELINE_SCENARIOS.filter((s) =>
    only ? only.includes(s.id) : s.row !== "checks",
  );
  assertCheckBatch(scenarios, Number(args.concurrency));
  const dir = join(args.out, config);
  mkdirSync(dir, { recursive: true });
  const first = readdirSync(dir).filter((f) => /^run-\d+\.json$/.test(f)).length + 1;
  for (let run = first; run < first + Number(args.runs); run++) {
    if (!args["no-restore"]) {
      console.log(`run ${run}: restoring snapshot ${args.name}`);
      console.log(await stack.restore(args.name));
    }
    await stack.waitHealthy();
    const secret = stack.loginSecret();
    const api = new Api(args["base-url"], args.user, secret);
    await api.checkGuardian();
    const loadBefore = loadavg();
    const startedAt = new Date().toISOString();
    const completed: ScenarioRun[] = [];
    const results = await pool(scenarios, Number(args.concurrency), async (s) => {
      await belowMaxLoad(s.id);
      // Scenarios played at once share the memory, so it is put back only
      // when they run one at a time.
      if (!args["keep-memory"] && Number(args.concurrency) === 1) stack.restoreMemory(args.name);
      const before = loadavg()[0] as number;
      const playStart = Date.now();
      const played = await playScenario(api, s, run).catch((error: unknown) => {
        if (s.row === "checks") {
          const delegated = error instanceof UnexpectedTask;
          if (delegated)
            completed.push({
              id: s.id,
              row: s.row,
              lang: s.lang,
              config,
              model: args.model as string,
              effort: args.effort as string,
              run,
              chatId: error.chatId,
              seconds: Math.round((Date.now() - playStart) / 1000),
              resultMs: null,
              turns: [],
              transcript: [],
              verdict: null,
              notes: ["batch halted: " + error.message],
            });
          const partial = join(
            dir,
            delegated ? "run-" + run + ".json" : "partial-" + Date.now() + ".json",
          );
          const failed = { id: s.id, reason: String(error) };
          writeFileSync(
            partial,
            JSON.stringify(
              {
                version: BASELINE_VERSION,
                config,
                model: args.model,
                effort: args.effort,
                run,
                startedAt,
                failed,
                scenarios: completed,
              },
              null,
              2,
            ),
          );
          if (delegated) writeReport();
          console.warn(
            "Saved interrupted check batch to " +
              partial +
              "; reset the disposable stack before continuing",
          );
        }
        throw error;
      });
      const result = { ...played, load: { before, after: loadavg()[0] as number } };
      if (s.row === "checks") completed.push(result);
      return result;
    });
    writeFileSync(
      join(dir, `run-${run}.json`),
      JSON.stringify(
        {
          version: BASELINE_VERSION,
          config,
          model: args.model,
          effort: args.effort,
          run,
          startedAt,
          concurrency: Number(args.concurrency),
          load: { before: loadBefore, after: loadavg() },
          scenarios: results,
        },
        null,
        2,
      ),
    );
  }
  writeReport();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});
