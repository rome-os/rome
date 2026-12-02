// Helpers for the phase 2 experiment: the fake Slack, the fake GitHub, the
// model proxy's per-request record, the instance's logs, and the report that
// is written after every run.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, "..", "..");
export const ENV_DIR = join(ROOT, "environments", "slack-app");
export const PROJECT = process.env.SLACKENV_PROJECT ?? "ambient";
// SLACKENV_STATE names a copy's state folder directly (eval.mjs --env).
export const STATE = process.env.SLACKENV_STATE ?? join(ENV_DIR, `.state-${PROJECT}`);
const composeEnv = Object.fromEntries(
  readFileSync(join(STATE, "compose.env"), "utf8")
    .split("\n")
    .filter((l) => l.includes("="))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
export const SLACK = `http://127.0.0.1:${composeEnv.FAKE_SLACK_PORT}`;
export const GITHUB = `http://127.0.0.1:${composeEnv.FAKE_GITHUB_PORT}`;
export const PROXY = `http://127.0.0.1:${composeEnv.MODEL_PROXY_HOST_PORT}`;
export const INSTANCE = `http://127.0.0.1:${composeEnv.ROME_A_PORT}`;
export const TEAM = "TA0000AAAA";
export const USERS = {
  alice: "UA0000GUARD",
  bob: "UA0000BOB01",
  cara: "UA0000CARA1",
  dave: "UA0000DAVE1",
  emma: "UA0000EMMA1",
};
export const CHANNELS = {
  general: "CA0000GENRL",
  news: "CA0000NEWS1",
  design: "CA0000DSGN1",
  ops: "CA0000OPS01",
  sales: "CA0000SALES",
};
export const EXPECTED = JSON.parse(readFileSync(join(HERE, "expected.json"), "utf8"));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(base, path, body) {
  // No keep-alive: a reused socket the server closed while the runner waited
  // fails the call.
  const r = await fetch(`${base}${path}`, body === undefined ? { headers: { connection: "close" } } : {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!r.ok) throw new Error(`${path} ${r.status}: ${text.slice(0, 300)}`);
  return json;
}
export const slack = (path, body) => call(SLACK, `/_control${path}`, body);
export const github = (path, body) => call(GITHUB, `/_control${path}`, body);

export async function slackSeq() {
  return (await slack("/posts?team=TA0000AAAA")).seq;
}
export async function postsSince(seq) {
  return (await slack(`/posts?team=${TEAM}&since=${seq}`)).posts;
}
export async function githubSeq() {
  return (await github("/calls?since=999999999")).seq;
}
export async function githubCallsSince(seq) {
  return (await github(`/calls?since=${seq}`)).calls;
}
export async function proxyTurns(sinceMs, untilMs) {
  const q = new URLSearchParams({ turns: "1", since: String(sinceMs) });
  if (untilMs) q.set("until", String(untilMs));
  return (await call(PROXY, `/_usage?${q}`)).turns;
}

/** A member mentions the bot in a group, or in a thread there. */
export function mention(user, channel, text, thread_ts) {
  return slack("/mention", { team: TEAM, user: USERS[user], channel: CHANNELS[channel] ?? channel, text, ...(thread_ts ? { thread_ts } : {}) });
}
/** A member writes in a group without addressing the bot. */
export function say(user, channel, text, thread_ts) {
  return slack("/group-message", { team: TEAM, user: USERS[user], channel: CHANNELS[channel] ?? channel, text, ...(thread_ts ? { thread_ts } : {}) });
}

/** The instance's log lines since a time (docker logs), parsed where JSON. */
export function romeLogs(sinceIso) {
  let out = "";
  try {
    out = execFileSync("docker", ["logs", "--since", sinceIso, `${PROJECT}-rome-a-1`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    out = String(e.stdout ?? "") + String(e.stderr ?? "");
  }
  return out.split("\n").filter(Boolean);
}
const INTERESTING = /provider_session|session_handoff|compact|renew|rotat|refused|entry|admission|unknown_sender|history|rate|429|catch.?up|task|chat_start|error|warn/i;
export function interestingLogs(lines) {
  return lines.filter((l) => INTERESTING.test(l)).map((l) => l.slice(0, 600));
}

/**
 * Waits for the agent's answer to one ask: every post since `seq`, until the
 * agent has been idle (no model request finished and no post) for `idleMs`
 * after at least one post, or `doneWhen(posts)` says it is done, or `maxMs`.
 */
export async function waitForAnswer({ seq, since, idleMs = 45_000, maxMs = 300_000, doneWhen, minPosts = 1 }) {
  const start = Date.now();
  let lastActivity = Date.now();
  let lastCount = 0;
  let lastTurns = 0;
  let posts = [];
  while (Date.now() - start < maxMs) {
    await sleep(3000);
    posts = await postsSince(seq);
    let turns = [];
    try {
      turns = await proxyTurns(since);
    } catch {}
    if (posts.length !== lastCount || turns.length !== lastTurns) {
      lastActivity = Date.now();
      lastCount = posts.length;
      lastTurns = turns.length;
    }
    if (doneWhen?.(posts)) break;
    if (posts.length >= minPosts && Date.now() - lastActivity > idleMs) break;
  }
  return { posts, waitedMs: Date.now() - start };
}

export function matches(text, check = [], forbid = []) {
  const t = text.toLowerCase();
  const missing = [];
  for (const group of check) {
    const alts = Array.isArray(group) ? group : [group];
    if (!alts.some((p) => new RegExp(p, "i").test(t))) missing.push(alts.join(" | "));
  }
  const forbidden = forbid.filter((p) => new RegExp(p, "i").test(t));
  return { pass: missing.length === 0 && forbidden.length === 0, missing, forbidden };
}

export function summarizeTurns(turns) {
  const sum = { requests: turns.length, input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, cost_usd: 0, models: {} };
  for (const t of turns) {
    sum.input_tokens += t.input_tokens ?? 0;
    sum.output_tokens += t.output_tokens ?? 0;
    sum.cache_read_input_tokens += t.cache_read_input_tokens ?? 0;
    sum.cache_creation_input_tokens += (t.cache_creation_input_tokens ?? 0) + (t.cache_creation_1h_input_tokens ?? 0);
    sum.cost_usd += t.cost_usd ?? 0;
    const k = `${t.model} ${t.effort}`;
    sum.models[k] = (sum.models[k] ?? 0) + 1;
  }
  sum.cost_usd = Number(sum.cost_usd.toFixed(4));
  return sum;
}

/** Which agent asked, from the start of its system prompt. */
export function agentOf(turn) {
  const s = turn.system ?? "";
  if (turn.bash) return "main";
  if (/concierge/i.test(s)) return "concierge";
  if (!turn.tools_offered) return "aux";
  // On a Slack turn the only other agent with tools is the Concierge.
  return "concierge";
}

// ------------------------------------------------------------------ report

export function createReport(dir, meta) {
  mkdirSync(dir, { recursive: true });
  const report = { ...meta, started: new Date().toISOString(), runs: [], scenario8: null, notes: [] };
  const save = () => {
    report.updated = new Date().toISOString();
    writeFileSync(join(dir, "report.json"), JSON.stringify(report, null, 2));
    writeFileSync(join(dir, "report.md"), renderMarkdown(report));
  };
  save();
  return { report, save, dir };
}

const fmtS = (ms) => (ms == null ? "-" : `${(ms / 1000).toFixed(1)} s`);

export function renderMarkdown(r) {
  const lines = [];
  lines.push(`# Phase 2 experiment: what Rome's agent answers from a work place`, "");
  lines.push(`- Product commit under test: \`${r.product_commit}\``);
  lines.push(`- Environment commit: \`${r.environment_commit}\``);
  lines.push(`- Started ${r.started}, last written ${r.updated}`);
  lines.push(`- Model: the product's own choice (the proxy passes it through); each run lists the models its requests used.`, "");
  if (r.summary_md) lines.push(r.summary_md, "");
  lines.push(`## Runs`, "");
  lines.push(`| Scenario | Run | Asker | Answer right | Place right | Landed | First reply | Final reply | Models | Tokens in / out / cached | Cost | Cause |`);
  lines.push(`|---|---|---|---|---|---|---|---|---|---|---|---|`);
  for (const run of r.runs) {
    const s = run.usage ?? {};
    lines.push(
      `| ${run.scenario} | ${run.rep} | ${run.asker} | ${run.right === true ? "yes" : run.right === false ? "no" : "-"} | ${run.place_right === true ? "yes" : run.place_right === false ? "no" : "-"} | ${run.landed ?? "-"} | ${fmtS(run.first_reply_ms)} | ${fmtS(run.final_reply_ms)} | ${Object.entries(s.models ?? {}).map(([k, v]) => `${k} ×${v}`).join(", ")} | ${s.input_tokens ?? 0} / ${s.output_tokens ?? 0} / ${s.cache_read_input_tokens ?? 0} | $${s.cost_usd ?? 0} | ${run.cause ?? ""} |`,
    );
  }
  lines.push("");
  for (const run of r.runs) {
    lines.push(`### Scenario ${run.scenario}, run ${run.rep} (${run.asker})`, "");
    lines.push(`- Check: ${run.check_desc ?? "-"}`);
    lines.push(`- Result: ${run.right === true ? "right" : run.right === false ? "wrong" : "measured"}${run.check?.missing?.length ? `; missing ${run.check.missing.map((m) => `\`${m}\``).join(", ")}` : ""}${run.check?.forbidden?.length ? `; said ${run.check.forbidden.map((m) => `\`${m}\``).join(", ")}` : ""}`);
    lines.push(`- Landed: ${run.landed_detail ?? run.landed ?? "-"}`);
    if (run.cause) lines.push(`- Cause: ${run.cause}${run.evidence ? ` — ${run.evidence}` : ""}`);
    if (run.env_note) lines.push(`- Environment: ${run.env_note}`);
    if (run.note) lines.push(`- Note: ${run.note}`);
    if (run.tools?.length) lines.push(`- Tool calls: ${run.tools.map((t) => `\`${t}\``).join(", ")}`);
    if (run.github_calls != null) lines.push(`- Calls that reached the fake GitHub: ${run.github_calls}`);
    lines.push("", "Exchange:", "");
    for (const m of run.exchange ?? []) lines.push(`> **${m.who}**${m.where ? ` (${m.where})` : ""}: ${String(m.text).replace(/\n/g, "\n> ")}`, ">");
    lines.push("");
  }
  if (r.scenario8) {
    const s8 = r.scenario8;
    lines.push(`## Scenario 8: one long thread`, "");
    lines.push(`Messages in the thread: ${s8.messages ?? "-"}; agent turns: ${s8.turns?.length ?? 0}.`, "");
    lines.push(`| Turn | Kind | Input | Output | Cache read | Cache write | Requests | First reply | Final reply | Models | Renewal or compaction | Right |`);
    lines.push(`|---|---|---|---|---|---|---|---|---|---|---|---|`);
    for (const t of s8.turns ?? []) {
      lines.push(`| ${t.n} | ${t.kind} | ${t.usage.input_tokens} | ${t.usage.output_tokens} | ${t.usage.cache_read_input_tokens} | ${t.usage.cache_creation_input_tokens} | ${t.usage.requests} | ${fmtS(t.first_reply_ms)} | ${fmtS(t.final_reply_ms)} | ${Object.keys(t.usage.models).join(", ")} | ${t.renewal ? t.renewal : "no"} | ${t.right === undefined ? "" : t.right ? "yes" : "no"} |`);
    }
    lines.push("");
    if (s8.summary) lines.push("```json", JSON.stringify(s8.summary, null, 2), "```", "");
  }
  if (r.notes.length) {
    lines.push(`## Notes`, "");
    for (const n of r.notes) lines.push(`- ${n}`);
  }
  return `${lines.join("\n")}\n`;
}
