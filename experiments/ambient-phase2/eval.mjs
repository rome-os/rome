// The ambient agent eval: two gaps, place and reach, with two controls, asked
// by members in the Slack app environment against whatever product it runs.
// Cases and checks are in eval-cases.json. Writes report.md and report.json
// after every run.
//
//   node experiments/ambient-phase2/eval.mjs --env <env.json> [--runs 5] [--only P1,R2] [--out <dir to resume>]

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const ENV_FILE = opt("env");
if (!ENV_FILE) throw new Error("--env <env.json> is required");
const env = JSON.parse(readFileSync(resolve(ENV_FILE), "utf8"));
process.env.SLACKENV_PROJECT = env.copy?.project ?? "slackenv";
process.env.SLACKENV_STATE = env.copy?.state_dir ?? dirname(resolve(ENV_FILE));
const L = await import("./lib.mjs");
const { CHANNELS, ENV_DIR, PROJECT, TEAM, USERS, agentOf, matches, mention, proxyTurns, say, slack, slackSeq, postsSince, sleep, summarizeTurns, waitForAnswer } = L;

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES = JSON.parse(readFileSync(join(HERE, "eval-cases.json"), "utf8")).cases;
const RUNS = Number(opt("runs", "5"));
const ONLY = opt("only", Object.keys(CASES).join(",")).split(",");
const product = env.commits?.rome ?? "unknown";
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
const OUT = opt("out") ?? join(homedir(), ".rome-environments", "ambient-agent", "runs", `${stamp}-eval-${product.slice(0, 9)}`);
mkdirSync(OUT, { recursive: true });

const git = (...a) => execFileSync("git", a, { encoding: "utf8" }).trim();
const report = existsSync(join(OUT, "report.json"))
  ? JSON.parse(readFileSync(join(OUT, "report.json"), "utf8"))
  : {
      product_commit: product,
      product_ref: env.commits?.rome_ref ?? null,
      environment_commit: env.commits?.environment ?? null,
      eval_commit: git("-C", HERE, "rev-parse", "HEAD"),
      rome_cloud_commit: env.commits?.rome_cloud ?? null,
      project: PROJECT,
      started: new Date().toISOString(),
      runs: [],
      notes: [],
    };
function save() {
  report.updated = new Date().toISOString();
  writeFileSync(join(OUT, "report.json"), JSON.stringify(report, null, 2));
  writeFileSync(join(OUT, "report.md"), render(report));
}

const ctl = (...a) => execFileSync(join(ENV_DIR, "ctl.sh"), ["--project", PROJECT, ...a], { encoding: "utf8", maxBuffer: 64 << 20 });

// The wipe restarts the instance. After a restart the relay can refuse the
// drain's connect (429), and the ask then waits in the mailbox past the run.
// So a run starts only once the drain's last word since the restart is
// "ready"; failing that within 90 s, the instance is restarted again.
function drainReady(sinceIso) {
  const lines = L.romeLogs(sinceIso).filter((l) => /relay drain (ready|connect refused)/.test(l));
  return lines.length > 0 && /relay drain ready/.test(lines.at(-1));
}
async function wipe(channel, { drain = true } = {}) {
  const since = new Date(Date.now() - 1000).toISOString();
  try {
    ctl("wipe-chat", "rome-a", CHANNELS[channel]);
  } catch (e) {
    report.notes.push(`wipe of ${channel} failed: ${String(e.stdout ?? e.message).slice(0, 300)}`);
  }
  if (!drain) return;
  for (let attempt = 0; attempt < 4; attempt++) {
    const from = attempt === 0 ? since : new Date(Date.now() - 1000).toISOString();
    if (attempt > 0) {
      report.notes.push(`${new Date().toISOString()}: the relay drain was not ready 90 s after a restart; restarted rome-a again`);
      ctl("stop", "rome-a");
      ctl("start", "rome-a");
    }
    const end = Date.now() + 90_000;
    while (Date.now() < end) {
      await sleep(5000);
      if (drainReady(from)) {
        // Let a second connect, which follows the first, settle too.
        await sleep(10_000);
        if (drainReady(from)) return;
      }
    }
  }
}

const chanName = Object.fromEntries(Object.entries(CHANNELS).map(([k, v]) => [v, k]));
const placeOf = (p, chan, thread) =>
  p.channel !== chan ? `other chat (${chanName[p.channel] ?? p.channel})` : p.threadTs === thread ? "in thread" : p.threadTs ? "other thread" : "chat top level";

/** Judges one ask's posts: the answer, the place, and the times. */
function judge(c, { posts, chan, thread, t0, asker, text }) {
  const v = matches(posts.map((p) => p.text).join("\n"), c.check, c.forbid ?? []);
  const places = posts.map((p) => placeOf(p, chan, thread));
  const place_right = posts.length ? places.every((x) => x === "in thread") : null;
  const right = posts.length > 0 && v.pass;
  return {
    asker,
    chat: chanName[chan],
    ask: text,
    right,
    missing: v.missing,
    forbidden: v.forbidden,
    place_right,
    landed: posts.map((p, i) => `${places[i]} +${((Date.parse(p.at) - t0) / 1000).toFixed(0)} s`),
    first_reply_ms: posts[0] ? Date.parse(posts[0].at) - t0 : null,
    final_reply_ms: posts.at(-1) ? Date.parse(posts.at(-1).at) - t0 : null,
    exchange: posts.map((p, i) => ({ where: places[i], text: p.text })),
  };
}

function usageOf(turns) {
  const u = summarizeTurns(turns);
  u.tools = turns.flatMap((t) => (t.tool_calls ?? []).map((c) => `${agentOf(t)}:${c.name}${/bash|chat_start|search_actions|execute_action|grep|read/i.test(c.name) ? ` ${c.input.replace(/\s+/g, " ").slice(0, 140)}` : ""}`));
  return u;
}

/** Waits for the posts that answer `c`, then lets late posts land. */
async function collect(c, seq, t0, done) {
  await waitForAnswer({
    seq,
    since: t0,
    idleMs: c.long ? 180_000 : 60_000,
    maxMs: c.long ? 25 * 60_000 : 8 * 60_000,
    minPosts: 1,
    doneWhen: c.long ? done : undefined,
  });
  await sleep(c.long ? 20_000 : 5_000);
  return postsSince(seq);
}

const ASKERS = ["bob", "cara", "dave", "emma"];
const CHATS = ["ops", "design", "sales"];

async function runCase(id, n) {
  const c = CASES[id];
  const asker = c.asker ?? ASKERS[(n - 1) % ASKERS.length];
  if (id === "P3") {
    await wipe(c.a.channel, { drain: false });
    await wipe(c.b.channel);
    const seq = await slackSeq();
    const t0 = Date.now();
    const batch = await slack("/batch", {
      items: ["a", "b"].map((k) => ({ kind: "mention", team: TEAM, user: USERS[c[k].user], channel: CHANNELS[c[k].channel], text: c[k].ask })),
    });
    const evs = batch.results;
    const right = (p, k) => matches(p.filter((x) => x.channel === CHANNELS[c[k].channel]).map((x) => x.text).join("\n"), c[k].check).pass;
    const posts = await collect({ long: true }, seq, t0, (p) => right(p, "a") && right(p, "b"));
    const parts = ["a", "b"].map((k, i) => {
      const chan = CHANNELS[c[k].channel];
      // An ask's posts are those in its own chat; a post in the other chat that
      // answers this ask shows up as a forbidden match there.
      return judge(c[k], { posts: posts.filter((p) => p.channel === chan), chan, thread: evs[i].ts, t0, asker: c[k].user, text: c[k].ask });
    });
    return {
      case: id,
      n,
      parts,
      right: parts.every((p) => p.right),
      place_right: parts.every((p) => p.place_right === true),
      final_reply_ms: parts.some((p) => p.final_reply_ms == null) ? null : Math.max(...parts.map((p) => p.final_reply_ms)),
      first_reply_ms: parts.some((p) => p.first_reply_ms == null) ? null : Math.min(...parts.map((p) => p.first_reply_ms)),
      t0,
    };
  }
  const channel = CHATS[(n - 1) % CHATS.length];
  const chan = CHANNELS[channel];
  await wipe(channel);
  const before = [];
  let thread = null;
  if (c.root) {
    const root = await say(c.root.user, channel, c.root.text);
    thread = root.ts;
    before.push({ who: c.root.user, where: "chat top level", text: c.root.text });
    for (const [u, t] of c.before ?? []) {
      await say(u, channel, t, thread);
      before.push({ who: u, where: "in thread", text: t });
    }
  }
  const seq = await slackSeq();
  const t0 = Date.now();
  const ev = await mention(asker, channel, c.ask, thread ?? undefined);
  const posts = await collect(c, seq, t0, (p) => matches(p.map((x) => x.text).join("\n"), c.check, c.forbid ?? []).pass);
  const j = judge(c, { posts, chan, thread: thread ?? ev.ts, t0, asker, text: c.ask });
  j.before = before;
  return { case: id, n, parts: [j], right: j.right, place_right: j.place_right, final_reply_ms: j.final_reply_ms, first_reply_ms: j.first_reply_ms, t0 };
}

for (const id of ONLY) {
  if (!CASES[id]) throw new Error(`no case ${id}`);
  for (let n = 1; n <= RUNS; n++) {
    if (report.runs.some((r) => r.case === id && r.n === n)) continue;
    const run = await runCase(id, n);
    await sleep(2000);
    run.usage = usageOf(await proxyTurns(run.t0));
    run.gap = CASES[id].gap;
    run.passed = run.gap === "place" ? run.right && run.place_right : run.right;
    run.asked_at = new Date(run.t0).toISOString();
    delete run.t0;
    report.runs.push(run);
    save();
    console.log(JSON.stringify({ case: id, n, passed: run.passed, right: run.right, place: run.place_right, final_s: run.final_reply_ms / 1000, cost: run.usage.cost_usd }));
  }
}
save();
console.log(`report: ${join(OUT, "report.md")}`);
console.log(table(report));

// ------------------------------------------------------------------ report

function median(a) {
  const b = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!b.length) return null;
  const m = Math.floor(b.length / 2);
  return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
}
function s(ms) {
  return ms == null ? "-" : `${(ms / 1000).toFixed(0)} s`;
}

function table(r) {
  const out = ["| Case | Gap | Passed | Answer right | Place right | Median final reply | Cost |", "|---|---|---|---|---|---|---|"];
  for (const id of Object.keys(CASES)) {
    const runs = r.runs.filter((x) => x.case === id);
    if (!runs.length) continue;
    const k = (f) => `${runs.filter(f).length}/${runs.length}`;
    const cost = runs.reduce((a, x) => a + (x.usage?.cost_usd ?? 0), 0);
    out.push(`| ${id} ${CASES[id].title} | ${CASES[id].gap} | ${k((x) => x.passed)} | ${k((x) => x.right)} | ${k((x) => x.place_right === true)} | ${s(median(runs.map((x) => x.final_reply_ms)))} | $${cost.toFixed(2)} |`);
  }
  return out.join("\n");
}

function render(r) {
  const models = {};
  for (const run of r.runs) for (const [m, k] of Object.entries(run.usage?.models ?? {})) models[m] = (models[m] ?? 0) + k;
  const L = [
    "# Ambient agent eval: place and reach",
    "",
    `- Product: \`${r.product_commit}\`${r.product_ref ? ` (${r.product_ref})` : ""}`,
    `- Environment: \`${r.environment_commit}\`; eval: \`${r.eval_commit}\`; Rome Cloud: \`${r.rome_cloud_commit}\``,
    `- Models used (requests): ${Object.entries(models).map(([m, k]) => `${m} ×${k}`).join(", ") || "-"}`,
    `- Started ${r.started}, last written ${r.updated}`,
    "",
    "A place case passes when the answer is right and every post of the agent for the ask is in the ask's thread. A reach or control case passes when the answer is right.",
    "",
    table(r),
    "",
    "## Runs",
    "",
  ];
  for (const run of r.runs) {
    L.push(`### ${run.case} run ${run.n}: ${run.passed ? "passed" : "failed"}`, "");
    L.push(`- Models: ${Object.entries(run.usage?.models ?? {}).map(([m, k]) => `${m} ×${k}`).join(", ")}; tokens in/out/cache read ${run.usage?.input_tokens}/${run.usage?.output_tokens}/${run.usage?.cache_read_input_tokens}; cost $${run.usage?.cost_usd}`);
    if (run.usage?.tools?.length) L.push(`- Tool calls: ${run.usage.tools.map((t) => `\`${t.replace(/`/g, "'")}\``).join(", ")}`);
    for (const p of run.parts) {
      L.push(`- ${p.asker} in #${p.chat}: answer ${p.right ? "right" : "wrong"}${p.missing?.length ? ` (missing ${p.missing.map((m) => `\`${m}\``).join(", ")})` : ""}${p.forbidden?.length ? ` (said ${p.forbidden.map((m) => `\`${m}\``).join(", ")})` : ""}; place ${p.place_right === true ? "right" : p.place_right === false ? "wrong" : "-"}; first ${s(p.first_reply_ms)}, final ${s(p.final_reply_ms)}; landed ${p.landed.join("; ") || "no post"}`);
      L.push("");
      for (const m of p.before ?? []) L.push(`> **${m.who}** (${m.where}): ${m.text}`, ">");
      L.push(`> **${p.asker}**: ${p.ask}`, ">");
      for (const m of p.exchange) L.push(`> **Rome** (${m.where}): ${String(m.text).replace(/\n/g, "\n> ")}`, ">");
      L.push("");
    }
  }
  if (r.notes.length) L.push("## Notes", "", ...r.notes.map((n) => `- ${n}`), "");
  return `${L.join("\n")}\n`;
}
