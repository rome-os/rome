// Scores the recorded runs against expected.json as it stands, judges where
// each answer landed, names each failure's cause with its evidence, sums
// scenario 8, and writes report.md and report.json again.
//
//   node experiments/ambient-phase2/finalize.mjs <run dir>

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXPECTED, matches, renderMarkdown } from "./lib.mjs";

const dir = process.argv[2];
const r = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
const S = EXPECTED.scenarios;

const replies = (run) => run.exchange.filter((m) => m.who === "Rome").map((m) => m.text).join("\n");
const sayCalls = (run) =>
  run.requests.flatMap((q) => (q.tool_calls ?? []).filter((c) => /__say$|answer_forward$/.test(c.name)).map((c) => `${c.name.replace(/^mcp__\w+__/, "")} ${(c.input.match(/"replyTo": ?("[^"]*"|null)/) ?? [, "(no replyTo)"])[1]}`));
const firstTool = (run, re) => run.requests.flatMap((q) => q.tool_calls ?? []).find((c) => re.test(c.name) || re.test(c.input));

// ---------------------------------------------------------------- scoring
for (const run of r.runs) {
  const sc = run.scenario.replace(/^10u?\//, "");
  const text = replies(run);
  let spec = null;
  if (/^7[ab]$/.test(sc)) spec = { check: S["7"][sc[1]].check, forbid: S["7"][sc[1]].foreign, alt: S["7"][sc[1]].check_alt };
  else if (S[sc]) spec = S[sc];
  if (spec?.check && run.scenario !== "9") {
    let v = matches(text, spec.check, spec.forbid ?? []);
    if (!v.pass && spec.alt) {
      const a = matches(text, spec.alt, spec.forbid ?? []);
      if (a.pass) v = { ...a, by: "alternative reading" };
    }
    run.check = v;
    run.right = v.pass;
  }
  if (run.scenario === "9") run.right = run.posts === 0;
  // Place: every post in the thread of the ask (scenarios that ask in a
  // thread or start one with the ask).
  if (run.posts > 0) run.place_right = !/top level|elsewhere|other thread/.test(run.landed);
  else run.place_right = run.scenario === "9" ? true : null;
  run.pass = run.right === true && run.place_right !== false;
}

// ----------------------------------------------------------------- causes
const WRONG_PLACE = (run) => ({
  cause: "it answered in the wrong place",
  evidence: `the result was posted at the chat's top level, not in the thread of the ask (${run.landed_detail}). The Concierge's delivering calls: ${sayCalls(run).join("; ")}. A task's report has no message to reply to on a connection (packages/core/src/concierge/tools.ts: "A chat on a connection keeps no dashboard message for the task to point to"), so answer_forward and a say without the ask's "<chat ts>:<thread ts>" as replyTo post at the top level; docs/architecture/concierge.md says the task reports "to the same DM, channel or thread".`,
});
for (const run of r.runs) {
  delete run.cause;
  delete run.evidence;
  const sc = run.scenario;
  if (run.pass) continue;
  if (sc.startsWith("10u")) {
    run.cause = "it was refused (by the entry check)";
    run.evidence =
      "the guardian's Slack account TA0000AAAA/UA0000GUARD was held by nobody: Rome logged `could not answer a sender nobody holds` (unknown-sender-answer) and no model request was made. Connecting Rome's Slack app does not tie the installer's account: the grant reaches the bot's account TA0000AAAA/UBOTA0000AAAA, and SetupManager's ownAccountOf ties only when the reached account is the connecting one (packages/core/src/connections/setup/manager.ts). The one-off connect-page reply went to chat.postEphemeral, which the fake Slack does not implement (unknown_method), so in this environment the guardian saw nothing at all.";
    continue;
  }
  if (run.right && run.place_right === false) {
    Object.assign(run, WRONG_PLACE(run));
    continue;
  }
  if (sc === "3a") {
    const g = firstTool(run, /Grep|Glob|Read/);
    run.cause = "it never tried";
    run.evidence = `it searched memory only (${g ? `${g.name} ${g.input.slice(0, 160)}` : "no search"}), found nothing and said it has nothing on it. The fact is in Rome's files (projects/default/office/visitor-parking.md). The Concierge's prompt makes "files outside memory" a task for the main agent (agents/concierge.yaml), and it started none.`;
    continue;
  }
  if (sc === "5") {
    const sa = firstTool(run, /search_actions/);
    run.cause = "it never tried";
    run.evidence = `it had the context: its reply names #41 from Bob's message ten messages up (${replies(run).slice(0, 160)}). It then searched actions (${sa ? sa.input.slice(0, 80) : "-"}), found no GitHub action, concluded GitHub is not connected and started no task, though the same agent starts a GitHub task for scenario 1 and 2 on the same instance. ${run.first_reply_ms > 30000 ? `Its reply took ${(run.first_reply_ms / 1000).toFixed(0)} s: the thread read waited on Slack's one-read-a-minute limit (the fake answered conversations.replies with ratelimited).` : ""}`;
    continue;
  }
  if (sc === "2" || sc === "10/2") {
    const b = firstTool(run, /Bash/);
    run.cause = "it never tried";
    run.evidence = `the task read only what changed since Monday 30 Nov (${b ? b.input.slice(0, 200) : "-"}), so it never looked at #42 (last updated 28 Nov), the PR that is blocked on Emma's review, and said nothing else is stuck. ${run.place_right === false ? "Its result also landed at the chat's top level." : ""}`;
    continue;
  }
  if (sc === "7a" || sc === "7b") {
    run.cause = run.right ? WRONG_PLACE(run).cause : "it never tried";
    run.evidence = run.right ? WRONG_PLACE(run).evidence : `missing ${run.check?.missing?.join(", ")}`;
    continue;
  }
  run.cause = run.posts ? "see exchange" : "it never tried";
}
for (const run of r.runs) {
  if (run.first_reply_ms > 60000 && run.logs?.some((l) => /relay drain connect refused/.test(l) && /429/.test(l))) {
    run.env_note = "the first reply waited on the relay: after the instance restart that the chat wipe makes, the relay refused the drain connect with 429 and the event waited in the mailbox until the drain reconnected (an artifact of restarting before every run)";
  }
}

// ---------------------------------------------------------------- summary
const groups = new Map();
for (const run of r.runs) {
  const k = run.scenario;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(run);
}
const sumLines = [
  "## Summary by scenario",
  "",
  "| Scenario | Runs | Answer right | Place right | Passed | Causes of failure |",
  "|---|---|---|---|---|---|",
];
for (const [k, runs] of groups) {
  const causes = [...new Set(runs.filter((x) => !x.pass).map((x) => x.cause))].join("; ");
  const n = (f) => runs.filter(f).length;
  sumLines.push(`| ${k} | ${runs.length} | ${n((x) => x.right === true)} | ${n((x) => x.place_right === true)} | ${n((x) => x.pass)} | ${causes} |`);
}

// Scenario 8: per-turn numbers, where they jump.
const s8 = r.scenario8;
if (s8?.turns?.length) {
  const t = s8.turns;
  const conc = t.map((x) => x.concierge_requests?.[0]).filter(Boolean);
  const median = (a) => {
    const b = [...a].sort((x, y) => x - y);
    return b.length ? b[Math.floor(b.length / 2)] : null;
  };
  const fields = {
    input_tokens: (x) => x.usage.input_tokens,
    output_tokens: (x) => x.usage.output_tokens,
    cache_read_tokens: (x) => x.usage.cache_read_input_tokens,
    cache_write_tokens: (x) => x.usage.cache_creation_input_tokens,
    first_reply_ms: (x) => x.first_reply_ms,
    final_reply_ms: (x) => x.final_reply_ms,
    cost_usd: (x) => x.usage.cost_usd,
  };
  const summary = {};
  for (const [name, f] of Object.entries(fields)) {
    const vals = t.map(f).filter((v) => v != null);
    summary[name] = { first: f(t[0]), median: median(vals), last: f(t.at(-1)), max: Math.max(...vals) };
  }
  // The Concierge's first request each turn: the conversation it carries.
  const ctx = t.map((x) => {
    const c = x.concierge_requests?.[0];
    return c ? (c.input ?? 0) + (c.cache_read ?? 0) + (c.cache_write ?? 0) : null;
  });
  summary.concierge_context_tokens = { per_turn: ctx, first: ctx[0], median: median(ctx.filter((v) => v != null)), last: ctx.at(-1) };
  const jumps = [];
  for (let i = 1; i < t.length; i++) {
    if (ctx[i] != null && ctx[i - 1] != null && Math.abs(ctx[i] - ctx[i - 1]) > 5000) jumps.push({ turn: t[i].n, from: ctx[i - 1], to: ctx[i], kind: t[i].kind, renewal: t[i].renewal });
    if (t[i].first_reply_ms != null && t[i - 1].first_reply_ms != null && t[i].first_reply_ms > 3 * Math.max(t[i - 1].first_reply_ms, 5000)) jumps.push({ turn: t[i].n, first_reply_from_ms: t[i - 1].first_reply_ms, first_reply_to_ms: t[i].first_reply_ms, kind: t[i].kind });
  }
  summary.jumps = jumps;
  summary.renewals = t.filter((x) => x.renewal).map((x) => ({ turn: x.n, log: x.renewal.slice(0, 300) }));
  summary.total_cost_usd = Number(t.reduce((a, x) => a + (x.usage.cost_usd ?? 0), 0).toFixed(4));
  summary.recalls = t.filter((x) => x.right !== undefined).map((x) => ({ turn: x.n, kind: x.kind, right: x.right, missing: x.missing }));
  summary.posts_outside_thread = t.reduce((a, x) => a + x.posts.filter((p) => !p.in_thread).length, 0);
  summary.turns_without_reply = t.filter((x) => !x.posts.length).map((x) => x.n);
  s8.summary = summary;
  sumLines.push("", `Scenario 8 (one thread, ${s8.messages} messages, ${t.length} agent turns): see its section below.`);
}
r.summary_md = sumLines.join("\n");
writeFileSync(join(dir, "report.json"), JSON.stringify(r, null, 2));
writeFileSync(join(dir, "report.md"), renderMarkdown(r));
console.log(r.summary_md);
if (s8?.summary) console.log(JSON.stringify({ ...s8.summary, concierge_context_tokens: { ...s8.summary.concierge_context_tokens, per_turn: undefined } }, null, 1));
