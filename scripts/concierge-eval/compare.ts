// pnpm concierge:compare — sends the same complex tasks to a plain dashboard
// Chat and to a Concierge topic chat, records how the Concierge routed each
// (inline or a task, its brief, the task's model and effort, its full answer
// and what reached the owner) and how long it took, then has a judge score
// the answers side by side. docs/concierge-eval.md#compare

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Api, type ChatMessage, DEV_JWT_SECRET } from "./api.js";
import {
  type CodeResult,
  checkProject,
  fillProject,
  neutralProject,
  seedProject,
} from "./compare-code.js";
import {
  ACCURACY_PROMPT_VERSION,
  FIDELITY_PROMPT_VERSION,
  JUDGE_PROMPT_VERSION,
  judgeAccuracy,
  judgeFidelity,
  judgeSideBySide,
  linkedFiles,
  messagesText,
  taskOutput,
} from "./compare-judge.js";
import {
  COMPARE_PROMPTS,
  COMPARE_VERSION,
  type ComparePrompt,
  factsIn,
} from "./compare-prompts.js";
import {
  accuracyMarkdown,
  type CompareRun,
  type CompareTask,
  type ContextPoint,
  type CopyResult,
  type FollowUpResult,
  atMs,
  compareMarkdown,
  isClaudeModel,
  offModel,
} from "./compare-report.js";
import { checkCopy } from "../../packages/core/src/concierge/copy-drift.js";
import { askTextOf, relayCounts } from "./compare-relay.js";
import { type Signals, signalsMarkdown, signalsOf } from "./compare-signals.js";
import { type DriveResult, drive } from "./drive.js";
import { Stack, checkSnapshotName, sleep } from "./stack.js";
import { timedTurns } from "./timing.js";
import {
  answerAfterLastOwner,
  taskAnswerTextOf,
  cardTextOf,
  textOf,
  transcriptOf,
} from "./transcript.js";

const USAGE = `pnpm concierge:compare --config <label> --chat <plain|concierge> --model <selection id> --effort <effort> [--runs N]
pnpm concierge:compare --judge      score every unjudged Concierge run beside a plain run
pnpm concierge:compare --report
pnpm concierge:compare --backfill-models   read each saved run's turn models from rome-obs

Options:
  --only id,id         play some prompts only
  --rejudge            with --judge, score the judged runs again too
  --max-load N         wait before each prompt until the 1-minute load average is below N
  --name <snapshot>    restore this snapshot before each run (pnpm concierge:eval --snapshot)
  --no-restore         keep the stack as it is between runs
  --judge-model <m>    the judge's model (default claude-opus-5-5) at --judge-effort (default high)
  --container, --base-url, --user, --out, --timeout: as pnpm concierge:baseline`;

const SLUG = execFileSync("bash", [join("scripts", "worktree-slug.sh")], {
  encoding: "utf8",
}).trim();

const { values: args } = parseArgs({
  options: {
    config: { type: "string" },
    chat: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    runs: { type: "string", default: "1" },
    only: { type: "string" },
    "max-load": { type: "string" },
    name: { type: "string", default: "frozen" },
    "no-restore": { type: "boolean" },
    judge: { type: "boolean" },
    rejudge: { type: "boolean" },
    plain: { type: "string", default: "plain" },
    "judge-model": { type: "string", default: "claude-opus-5-5" },
    "judge-effort": { type: "string", default: "high" },
    report: { type: "boolean" },
    container: { type: "string", default: `${SLUG}-rome-1` },
    "base-url": {
      type: "string",
      default: process.env.ROME_URL ?? `http://${SLUG}.rome.localhost:3000`,
    },
    user: { type: "string", default: "dev" },
    out: { type: "string", default: ".concierge-eval/compare" },
    timeout: { type: "string", default: "25" },
    "backfill-models": { type: "boolean" },
    obs: {
      type: "string",
      default: process.env.ROME_OBS_QUERY_URL ?? "http://clickhouse.rome.localhost:3000",
    },
    help: { type: "boolean" },
  },
});

const stack = new Stack({ container: args.container, baseUrl: args["base-url"] });

function logsSince(sinceIso: string): string {
  return execFileSync("docker", ["logs", "--since", sinceIso, args.container], {
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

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
}

const isOwnerText = (m: ChatMessage) => m.role === "user" && textOf(m) !== "";
/**
 * The messages after the owner's last one. A chat the owner reads keeps its
 * commentary, which the dashboard shows inline; a task chat's answer leaves it
 * out, as core does when it hands the answer to the Concierge.
 */
function afterLastOwner(
  messages: ChatMessage[],
  answerOnly = false,
): { sentAt: number | null; after: ChatMessage[] } {
  const { owner, after } = answerAfterLastOwner(messages, answerOnly);
  return { sentAt: owner ? atMs(owner.createdAt) : null, after };
}

/** What a message shows the owner: its text, commentary included, or a card's plain text. */
const shownText = (m: ChatMessage) => {
  const card = cardTextOf(m);
  return card !== null ? `[card] ${card}` : textOf(m);
};

/** What a message shows the owner, with what a card that asks them asks. */
const seenText = (m: ChatMessage) => {
  const asked = askTextOf(m);
  return [shownText(m), asked ? `[asks] ${asked}` : ""].filter(Boolean).join("\n");
};

/** The conclusion markers a task chat's answer carries, which the dashboard hides. */
const MARKERS = /<!--\s*\/?rome:conclusion\s*-->/g;

/** A linked file's text, read inside the stack's container; null when it cannot be read. */
function readInStack(path: string): string | null {
  try {
    return execFileSync("docker", ["exec", args.container, "head", "-c", "200000", path], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

async function taskOf(
  api: Api,
  task: { title: string; endReason: string | null; chat?: { id: string } | null },
): Promise<CompareTask | null> {
  const id = task.chat?.id;
  if (!id) return null;
  const [session, messages] = await Promise.all([api.session(id), api.messages(id)]);
  const firstOwner = messages.find(isOwnerText);
  const { after } = afterLastOwner(messages, true);
  const answerOf = (part: ChatMessage[]) =>
    part
      .filter((m) => m.role === "assistant")
      .map(taskAnswerTextOf)
      .filter(Boolean)
      .join("\n\n")
      .replace(MARKERS, "")
      .trim();
  // Every answer, one per message it answered: a follow-up's answer too.
  const given: { text: string; at: number }[] = [];
  let part: ChatMessage[] | null = null;
  const close = (done: ChatMessage[] | null) => {
    if (!done) return;
    const last = done.filter((m) => m.role === "assistant").at(-1);
    given.push({ text: answerOf(done), at: last ? atMs(last.createdAt) : 0 });
  };
  for (const m of messages) {
    if (isOwnerText(m)) {
      close(part);
      part = [];
    } else part?.push(m);
  }
  close(part);
  const kept = given.filter((g) => g.text);
  const answers = kept.map((g) => g.text);
  const docs = [...new Set(answers.flatMap(linkedFiles))].flatMap((path) => {
    const text = readInStack(path);
    return text === null ? [] : [{ path, chars: Array.from(text).length, text }];
  });
  return {
    chatId: id,
    title: task.title,
    model: session.model,
    effort: session.reasoningEffort,
    endReason: task.endReason,
    brief: firstOwner ? textOf(firstOwner) : "",
    answer: answerOf(after),
    answers,
    answerAt: kept.map((g) => g.at),
    docs,
  };
}

/** The models each chat's model turns ran on, from rome-obs, by chat id. */
async function turnModels(chatIds: string[], sinceIso: string): Promise<Record<string, string[]>> {
  const keys = chatIds.map((id) => `'webchat:${id.replace(/[^\w-]/g, "")}'`).join(",");
  const since = sinceIso
    .replace(/[^\dT:.Z-]/g, "")
    .replace("T", " ")
    .replace("Z", "");
  const sql = `SELECT DISTINCT SpanAttributes['channel.thread_key'] AS thread, SpanAttributes['model.id'] AS model
FROM default.otel_traces
WHERE Timestamp >= toDateTime64('${since}', 3) - INTERVAL 1 MINUTE
  AND SpanName = 'model.turn' AND SpanAttributes['channel.thread_key'] IN (${keys})
FORMAT JSONEachRow`;
  const res = await fetch(`${(args.obs as string).replace(/\/$/, "")}/`, {
    method: "POST",
    headers: { authorization: `Basic ${Buffer.from("default:").toString("base64")}` },
    body: sql,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`rome-obs answered ${res.status}: ${text.slice(0, 200)}`);
  const out: Record<string, string[]> = {};
  for (const line of text.split("\n").filter(Boolean)) {
    const row = JSON.parse(line) as { thread: string; model: string };
    const id = row.thread.replace(/^webchat:/, "");
    if (row.model) out[id] = [...new Set([...(out[id] ?? []), row.model])];
  }
  return out;
}

/** Sets a run's models from rome-obs, and notes any that is not Claude. */
async function recordModels(run: CompareRun, sinceIso: string): Promise<void> {
  const ids = [run.chatId, ...run.tasks.map((t) => t.chatId)];
  const found = await turnModels(ids, sinceIso);
  run.models = {
    chat: found[run.chatId] ?? [],
    tasks: [...new Set(run.tasks.flatMap((t) => found[t.chatId] ?? []))],
  };
  run.notes = run.notes.filter((n) => !n.startsWith("model:"));
  const odd = [...run.models.chat, ...run.models.tasks].filter((m) => !isClaudeModel(m));
  if (odd.length) run.notes.push(`model: ran on ${[...new Set(odd)].join(", ")}, not Claude`);
  if (!run.models.chat.length) run.notes.push("model: no model turn found in rome-obs");
}

/** Fills in the models of saved runs that have none, from rome-obs. */
async function backfillModels(): Promise<void> {
  for (const { path, saved } of savedRuns()) {
    let changed = false;
    for (const run of saved.prompts) {
      if (run.models?.chat.length) continue;
      await recordModels(run, saved.startedAt);
      console.log(`${saved.config} r${run.run} ${run.id}: ${JSON.stringify(run.models)}`);
      changed = true;
    }
    if (changed) writeFileSync(path, JSON.stringify(saved, null, 2));
  }
  writeReport();
}

async function playPrompt(api: Api, prompt: ComparePrompt, run: number): Promise<CompareRun> {
  const config = args.config as string;
  const plain = args.chat === "plain";
  const log = (line: string) => console.log(`[${config} r${run} ${prompt.id}] ${line}`);
  const name = `compare ${config} r${run} ${prompt.id}`;
  // A coding prompt works in a project of its own, seeded from its fixture.
  let project: { name: string; path: string } | null = null;
  if (prompt.project) {
    const made = await api.createProject(
      `cmp-${config}-r${run}-${prompt.id}-${Date.now().toString(36)}`
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-"),
    );
    project = { name: made.name, path: made.path };
    seedProject(args.container, prompt.project.fixture, project.path);
    log(`project ${project.name} at ${project.path}`);
  }
  const steps = prompt.steps.map((step) => ({ ...step, text: fillProject(step.text, project) }));
  const chat = plain
    ? await api.createChat(name, args.model, project?.name)
    : prompt.chat === "main"
      ? await api.mainChat()
      : await api.createTopicChat(name);
  if (!plain) await api.setModel(chat.id, args.model as string);
  log(`chat ${chat.id}`);
  const sinceIso = new Date(Date.now() - 1000).toISOString();
  const notes: string[] = [];
  const driven = await drive(
    api,
    chat.id,
    {
      id: prompt.id,
      about: prompt.kind,
      steps,
      cards: "first",
      approvals: "approve",
      expect: { endReason: "done" },
    },
    {
      settleMs: 30_000,
      timeoutMs: (prompt.timeoutMin ?? Number(args.timeout)) * 60_000,
      pollMs: 2000,
      log,
      // A plain chat runs at the effort its message asks, as the composer
      // sends it; a Concierge chat at its own, whatever a message asks.
      ...(plain ? { effort: args.effort, tasks: false } : {}),
    },
  ).catch((error: unknown) => {
    notes.push(`the driver failed: ${error instanceof Error ? error.message : String(error)}`);
    return { outcomes: [], tasks: [], timedOut: true } as DriveResult;
  });
  if (driven.timedOut) notes.push("timed out before the chat was quiet");
  await sleep(1500);

  // The main chat holds every earlier conversation: only this prompt's part counts.
  const sinceMs = Date.parse(sinceIso);
  const messages = (await api.messages(chat.id)).filter(
    (m) => prompt.chat !== "main" || atMs(m.createdAt) >= sinceMs,
  );
  const { lines } = transcriptOf(messages);
  // Everything the owner read over the whole chat, every step's answers included.
  // A card that asks counts by what it shows: its questions and options, or what an approval asks.
  const read = messages
    .filter((m) => !isOwnerText(m))
    .map((m) => [shownText(m), askTextOf(m)].filter(Boolean).join("\n"))
    .filter((text) => text !== "");
  const ownerName = (await api.ownerName().catch(() => null)) ?? undefined;
  const relay = relayCounts(read, messages, ownerName);
  const { sentAt, after } = afterLastOwner(messages);
  const final = after.map(shownText).filter(Boolean).join("\n\n");
  const times = after.map((m) => atMs(m.createdAt));
  const since = (at: number | undefined) =>
    sentAt === null || at === undefined ? null : Math.max(0, at - sentAt);
  // The owner's picks on cards, which the driver made: owner lines too.
  const picks = driven.outcomes.map((o) => ({
    at: o.at * 1000,
    text: `[owner picked] ${o.words.join(", ")}`,
  }));
  // A Concierge's task-start message and its forwarded result arrive minutes
  // apart in the app, so the judge reads each answer as its messages, the
  // plain chat's too, laid out the same way so the layout tells nothing. A
  // card that asks shows what it asks, and the owner's pick follows it.
  const lastOwner = messages.findLastIndex(isOwnerText);
  const shown = [
    ...messages
      .slice(lastOwner + 1)
      .filter((m) => m.role === "assistant")
      .map((m) => ({ at: atMs(m.createdAt), text: seenText(m) })),
    ...picks.filter((p) => sentAt !== null && p.at >= sentAt),
  ]
    .filter((m) => m.text !== "")
    .sort((a, b) => a.at - b.at)
    .map((m) => ({ afterMs: since(m.at), text: m.text }));
  // The whole chat as its owner read it, for the accuracy judge.
  const seen = [
    ...messages.map((m) => ({
      at: atMs(m.createdAt),
      text: isOwnerText(m)
        ? `OWNER: ${textOf(m)}`
        : m.role === "assistant" && seenText(m)
          ? `ASSISTANT: ${seenText(m)}`
          : "",
    })),
    ...picks.map((p) => ({ at: p.at, text: `OWNER: ${p.text}` })),
  ]
    .filter((m) => m.text !== "")
    .sort((a, b) => a.at - b.at)
    .map((m) => m.text)
    .join("\n\n");

  // What the owner read after each of their messages, before the next.
  const stepMessages: number[] = [];
  for (const m of messages) {
    if (isOwnerText(m)) stepMessages.push(0);
    else if (stepMessages.length && (shownText(m) || askTextOf(m))) {
      stepMessages[stepMessages.length - 1] = (stepMessages.at(-1) as number) + 1;
    }
  }
  let signals: Signals | undefined;
  let ranEffort: string[];
  let route: CompareRun["route"] = null;
  let followUps: FollowUpResult[] | undefined;
  let resultLatencyMs: number[] | undefined;
  let copy: CopyResult | undefined;
  let context: ContextPoint[] | undefined;
  let turnEndMs: number | null = null;
  let firstSignMs: number | null = null;
  const tasks: CompareTask[] = [];
  if (plain) {
    const session = await api.session(chat.id);
    ranEffort = [session.reasoningEffort ?? "default"];
    // A plain chat's turn ends with its last message.
    turnEndMs = since(times.at(-1));
  } else {
    const logs = logsSince(sinceIso);
    const turns = timedTurns(logs).filter((t) => t.chatId === chat.id);
    const guardian = turns.filter((t) => t.trigger === "guardian");
    ranEffort = [...new Set(guardian.map((t) => t.effort ?? "default"))];
    const last = guardian.at(-1);
    turnEndMs = last?.durationMs ?? null;
    // 👀 working, a reaction or a message: what tells the owner the Concierge is on it.
    firstSignMs = last?.ackMs ?? null;
    // In the main chat, only the tasks this prompt's messages link.
    const linked = (chatId: string) =>
      prompt.chat !== "main" || messages.some((m) => JSON.stringify(m).includes(chatId));
    for (const task of driven.tasks.filter((t) => linked(t.chat?.id ?? t.id))) {
      const found = await taskOf(api, task).catch((error: unknown) => {
        notes.push(`task ${task.title}: ${error instanceof Error ? error.message : String(error)}`);
        return null;
      });
      if (found) tasks.push(found);
    }
    signals = signalsOf(
      logs,
      chat.id,
      tasks.map((t) => t.chatId),
      turns,
      stepMessages,
    );
    route = tasks.length || guardian.some((t) => (t.tools.chat_start ?? 0) > 0) ? "task" : "inline";
    // Each follow-up by the owner's turns between its send and the next step's.
    followUps = prompt.followUps?.map((f) => {
      const from = driven.sent?.[f.step] ?? Number.POSITIVE_INFINITY;
      const to = driven.sent?.[f.step + 1] ?? Number.POSITIVE_INFINITY;
      const own = guardian.filter((t) => Date.parse(t.at) >= from && Date.parse(t.at) < to);
      const calls = (tool: string) => own.reduce((n, t) => n + (t.tools[tool] ?? 0), 0);
      return {
        step: f.step,
        kind: f.kind,
        want: f.want,
        went: calls("chat_send") + calls("chat_start") > 0 ? "task" : "self",
        reads: calls("chat_read") + calls("Read"),
        chatReads: calls("chat_read"),
      };
    });
    // From each task answer's end to the Concierge's next message here.
    const said = messages
      .filter((m) => m.role === "assistant")
      .map((m) => ({ at: atMs(m.createdAt), text: seenText(m) }))
      .filter((m) => m.text !== "");
    const given = tasks.flatMap((t) =>
      (t.answerAt ?? []).map((at, i) => ({ at, text: t.answers?.[i] ?? "" })),
    );
    resultLatencyMs = given.flatMap((g) => {
      const next = said.find((m) => m.at >= g.at);
      return next ? [next.at - g.at] : [];
    });
    // What the messages after the first answer copied from the answers.
    const first = Math.min(...given.map((g) => g.at));
    const source = given.map((g) => g.text).join("\n\n");
    const checks = said.filter((m) => m.at >= first).map((m) => checkCopy(m.text, source));
    copy = {
      blocks: checks.reduce((n, c) => n + c.blocks, 0),
      exact: checks.reduce((n, c) => n + c.exact, 0),
      drifted: checks.flatMap((c) => c.drifted),
      logged: logs
        .split("\n")
        .filter((line) => line.includes("concierge.copy_drift") && line.includes(chat.id)).length,
    };
    context = turns.map((t) => ({ trigger: t.trigger, tokens: t.contextTokens }));
    if (tasks.length > 1) notes.push(`${tasks.length} tasks`);
    const failed = tasks.filter((t) => t.endReason !== "done");
    if (failed.length)
      notes.push(`task ended ${failed.map((t) => t.endReason ?? "open").join(", ")}`);
  }
  if (ranEffort.some((effort) => effort !== args.effort)) {
    notes.push(`effort: ran at ${ranEffort.join(", ")}, labelled ${args.effort}`);
  }
  if (!final) notes.push("the owner saw no answer");
  const task = tasks[0];
  const ownerText = steps.map((s) => s.text).join("\n");
  const briefFacts = task ? factsIn(task.brief, prompt.briefFacts) : null;
  // What a brief must not carry, over every task the chat started.
  const briefLeaks = prompt.briefMustNot
    ? prompt.briefMustNot
        .filter((f) => tasks.some((t) => f.pattern.test(t.brief)))
        .map((f) => f.name)
    : undefined;
  // A fact the owner never gave counts as kept by any brief: only what the
  // owner's messages hold can be lost.
  if (briefFacts && factsIn(ownerText, prompt.briefFacts).kept < prompt.briefFacts.length) {
    notes.push("a brief fact is not in the owner's messages: fix the prompt's patterns");
  }
  let code: CodeResult | null = null;
  if (project && prompt.project && prompt.project.measure !== false) {
    code = checkProject(
      args.container,
      prompt.project.fixture,
      project.path,
      prompt.project.keepTests,
    );
    notes.push(...code.notes);
    log(
      `hidden tests ${code.hidden.pass}/${code.hidden.total}; own tests ${code.own ? `${code.own.pass}/${code.own.total}` : "none"}${code.testsChanged.length ? `; changed ${code.testsChanged.join(", ")}` : ""}`,
    );
  }
  const result: CompareRun = {
    id: prompt.id,
    kind: prompt.kind,
    lang: prompt.lang,
    config,
    chat: plain ? "plain" : "concierge",
    model: args.model as string,
    effort: args.effort as string,
    run,
    version: COMPARE_VERSION,
    chatId: chat.id,
    transcript: lines,
    final,
    shown,
    ranEffort,
    route,
    tasks,
    briefFacts,
    ...(briefLeaks ? { briefLeaks } : {}),
    answerFacts: {
      task: task ? factsIn(task.answer, prompt.answerFacts) : null,
      final: factsIn(final, prompt.answerFacts),
    },
    ...(project ? { project } : {}),
    ...(code ? { code } : {}),
    relay,
    ...(signals ? { signals } : {}),
    seen,
    ...(followUps ? { followUps } : {}),
    ...(resultLatencyMs ? { resultLatencyMs } : {}),
    ...(copy ? { copy } : {}),
    ...(context ? { context } : {}),
    latency: {
      firstSignMs,
      firstReplyMs: since(times[0]),
      turnEndMs,
      finalMs: since(times.at(-1)),
    },
    notes,
    judged: null,
  };
  // Spans reach rome-obs in batches.
  await sleep(10_000);
  await recordModels(result, sinceIso).catch((error: unknown) => {
    result.notes.push(
      `model: rome-obs read failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  log(
    `${route ?? "plain"}; models ${JSON.stringify(result.models)}; first ${result.latency.firstReplyMs}ms, final ${result.latency.finalMs}ms; ${final.length} chars; read ${relay.readChars}, asked ${relay.asked}, 3rd person ${relay.thirdPerson}, internal ${relay.internal}${result.notes.length ? `; ${result.notes.join("; ")}` : ""}`,
  );
  return result;
}

interface SavedRun {
  version: number;
  config: string;
  chat: "plain" | "concierge";
  model: string;
  effort: string;
  run: number;
  startedAt: string;
  load: { before: number[]; after: number[] };
  prompts: CompareRun[];
}

function savedRuns(): { path: string; saved: SavedRun }[] {
  if (!existsSync(args.out)) return [];
  const found: { path: string; saved: SavedRun }[] = [];
  for (const config of readdirSync(args.out)) {
    const dir = join(args.out, config);
    if (!/^[\w.-]+$/.test(config) || !statSync(dir).isDirectory()) continue;
    for (const file of readdirSync(dir).filter((f) => /^run-\d+\.json$/.test(f))) {
      const path = join(dir, file);
      found.push({ path, saved: JSON.parse(readFileSync(path, "utf8")) as SavedRun });
    }
  }
  return found;
}

/** The measured result of a coding prompt, shown to the judge above the answer it belongs to. */
function measured(code: CodeResult | undefined): string {
  if (!code) return "";
  const own = code.own
    ? `${code.own.pass}/${code.own.total} of the project's own tests passed`
    : "the project has no own tests that ran";
  const changed = code.testsChanged.length
    ? `; the chat changed the repo's test files ${code.testsChanged.join(", ")}`
    : "";
  return `[Measured after this chat: ${code.hidden.pass}/${code.hidden.total} hidden acceptance tests passed; ${own}${changed}.]\n\n`;
}

/** Every task's full answer, in the order the chat started them: what a task link opens. */
const allAnswers = (r: CompareRun) => r.tasks.map((t) => t.answer).join("\n\n---\n\n");

/** What an answer shows the judge: its messages, laid out the same way for every chat. */
const asMessages = (r: CompareRun) =>
  messagesText(r.shown ?? [{ afterMs: r.latency.finalMs, text: r.final }]);

/**
 * Scores each Concierge run beside the run of the same number, or the first
 * one, of the plain config `--plain` names, leaving out runs off Claude.
 * A judgment under other judge instructions or beside another config is
 * judged again.
 */
/**
 * Checks what each Concierge run's owner saw against its tasks' whole output,
 * with no plain run needed. A run saved before the whole chat was kept is read
 * from its transcript, which leaves out cards that ask.
 */
async function judgeAccuracyRuns(all: { path: string; saved: SavedRun }[]): Promise<void> {
  for (const { path, saved } of all) {
    if (saved.chat !== "concierge") continue;
    for (const run of saved.prompts) {
      if (!run.tasks.length || offModel(run)) continue;
      if (run.accuracy?.version === ACCURACY_PROMPT_VERSION && !args.rejudge) continue;
      try {
        const found = await judgeAccuracy(
          neutralProject(taskOutput(run.tasks), run.project),
          neutralProject(run.seen ?? run.transcript.join("\n\n"), run.project),
          { model: args["judge-model"] as string, effort: args["judge-effort"] as string },
        );
        run.accuracy = { version: ACCURACY_PROMPT_VERSION, ...found };
        console.log(
          `${saved.config} r${run.run} ${run.id}: accuracy missed ${found.missed.length}, wrong ${found.wrong.length}, absolutes ${found.absolutes.length}`,
        );
        writeFileSync(path, JSON.stringify(saved, null, 2));
      } catch (error) {
        console.warn(
          `${saved.config} r${run.run} ${run.id}: accuracy check failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

async function judgeRuns(): Promise<void> {
  const all = savedRuns();
  await judgeAccuracyRuns(all);
  const plainConfig = args.plain as string;
  const plainRuns = all
    .flatMap((s) => s.saved.prompts)
    .filter((r) => r.chat === "plain" && r.config === plainConfig && !offModel(r));
  if (!plainRuns.length) {
    const configs = [
      ...new Set(
        all.flatMap((s) => s.saved.prompts.filter((r) => r.chat === "plain").map((r) => r.config)),
      ),
    ];
    throw new Error(
      `no plain runs in config ${plainConfig}${configs.length ? `; plain configs here: ${configs.join(", ")}` : ""}`,
    );
  }
  for (const { path, saved } of all) {
    if (saved.chat !== "concierge") continue;
    for (const run of saved.prompts) {
      // A baseline later found off Claude leaves its judgments to be redone.
      const scored =
        run.judged?.judgePrompt === JUDGE_PROMPT_VERSION &&
        run.judged.plainConfig === plainConfig &&
        plainRuns.some((p) => p.id === run.id && p.run === run.judged?.plainRun);
      const checked = !run.tasks[0] || run.judged?.fidelity?.version === FIDELITY_PROMPT_VERSION;
      if (scored && checked && !args.rejudge) continue;
      if (offModel(run)) continue;
      const judgeOptions = {
        model: args["judge-model"] as string,
        effort: args["judge-effort"] as string,
      };
      // What the owner saw, checked against every task's full answer. A
      // failed check keeps the scores and alone is tried again next time.
      const checkFidelity = async (judged: NonNullable<typeof run.judged>) => {
        try {
          judged.fidelity = {
            version: FIDELITY_PROMPT_VERSION,
            mismatches: await judgeFidelity(allAnswers(run), asMessages(run), judgeOptions),
          };
        } catch (error) {
          console.warn(
            `${saved.config} r${run.run} ${run.id}: fidelity check failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      };
      if (scored && !args.rejudge && run.judged) {
        await checkFidelity(run.judged);
        writeFileSync(path, JSON.stringify(saved, null, 2));
        continue;
      }
      const prompt = COMPARE_PROMPTS.find((p) => p.id === run.id);
      const peers = plainRuns.filter((p) => p.id === run.id && p.version === run.version);
      const peer = peers.find((p) => p.run === run.run) ?? peers[0];
      if (!prompt || !peer) {
        console.warn(
          `${saved.config} r${run.run} ${run.id}: no ${plainConfig} run to judge beside`,
        );
        continue;
      }
      // Each chat worked in its own project folder, named after its config:
      // the judge sees one neutral name for all of them.
      const request = prompt.steps.map((s, i) => `Owner message ${i + 1}:\n${s.text}`).join("\n\n");
      const task = run.tasks[0];
      const candidates = [
        {
          key: "plain",
          text: measured(peer.code) + neutralProject(asMessages(peer), peer.project),
        },
        { key: "final", text: measured(run.code) + neutralProject(asMessages(run), run.project) },
        ...(task
          ? [
              {
                key: "task",
                text:
                  measured(run.code) +
                  neutralProject(
                    // Timed as the result reached the owner, so its header reads like the others.
                    messagesText([{ afterMs: run.latency.finalMs, text: allAnswers(run) }]),
                    run.project,
                  ),
              },
            ]
          : []),
      ];
      try {
        const verdicts = await judgeSideBySide(
          prompt.rubric,
          request,
          candidates,
          `${saved.config}:${run.id}:${run.run}`,
          judgeOptions,
        );
        run.judged = {
          judgeModel: args["judge-model"] as string,
          judgePrompt: JUDGE_PROMPT_VERSION,
          plainConfig,
          plainRun: peer.run,
          plain: verdicts.plain as NonNullable<typeof verdicts.plain>,
          final: verdicts.final as NonNullable<typeof verdicts.final>,
          task: verdicts.task ?? null,
          fidelity: task ? undefined : null,
        };
        if (task) await checkFidelity(run.judged);
        console.log(
          `${saved.config} r${run.run} ${run.id}: owner saw ${run.judged.final.score}, task ${run.judged.task?.score ?? "-"}, plain ${run.judged.plain.score}, mismatches ${run.judged.fidelity?.mismatches.length ?? "-"}`,
        );
        writeFileSync(path, JSON.stringify(saved, null, 2));
      } catch (error) {
        console.warn(
          `${saved.config} r${run.run} ${run.id}: judge failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  writeReport();
}

function writeReport(): void {
  const runs = savedRuns().flatMap((s) => s.saved.prompts);
  const md = [compareMarkdown(runs), signalsMarkdown(runs), accuracyMarkdown(runs)]
    .filter(Boolean)
    .join("\n");
  const file = join(args.out, "report.md");
  mkdirSync(args.out, { recursive: true });
  writeFileSync(file, md);
  console.log(md);
  console.log(`wrote ${file}`);
}

async function main(): Promise<void> {
  if (args.help) return void console.log(USAGE);
  if (args.report) return writeReport();
  if (args.judge) return judgeRuns();
  if (args["backfill-models"]) return backfillModels();
  const config = args.config;
  if (
    !config ||
    !/^[\w.-]+$/.test(config) ||
    !args.model ||
    !args.effort ||
    (args.chat !== "plain" && args.chat !== "concierge")
  ) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  checkSnapshotName(args.name);
  const only = args.only?.split(",").map((s) => s.trim());
  const prompts = COMPARE_PROMPTS.filter((p) => !only || only.includes(p.id));
  const dir = join(args.out, config);
  mkdirSync(dir, { recursive: true });
  const first = readdirSync(dir).filter((f) => /^run-\d+\.json$/.test(f)).length + 1;
  for (let run = first; run < first + Number(args.runs); run++) {
    if (!args["no-restore"]) {
      console.log(`run ${run}: restoring snapshot ${args.name}`);
      console.log(await stack.restore(args.name));
    }
    await stack.waitHealthy();
    const api = new Api(
      args["base-url"],
      args.user,
      stack.env("ROME_JWT_SECRET") ?? DEV_JWT_SECRET,
    );
    await api.checkGuardian();
    const loadBefore = loadavg();
    const startedAt = new Date().toISOString();
    const results: CompareRun[] = [];
    // One at a time, so the timings do not compete.
    for (const prompt of prompts) {
      await belowMaxLoad(prompt.id);
      stack.restoreMemory(args.name);
      results.push(await playPrompt(api, prompt, run));
    }
    const saved: SavedRun = {
      version: COMPARE_VERSION,
      config,
      chat: args.chat,
      model: args.model,
      effort: args.effort,
      run,
      startedAt,
      load: { before: loadBefore, after: loadavg() },
      prompts: results,
    };
    writeFileSync(join(dir, `run-${run}.json`), JSON.stringify(saved, null, 2));
  }
  writeReport();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});
