// Runs the phase 2 scenarios against the running `ambient` copy of the Slack
// app environment and writes report.md and report.json after every run.
//
//   node experiments/ambient-phase2/run.mjs --out <dir> [--only 1,2,3] [--reps 3] [--no-wipe]
//
// Every scenario but 8 runs in a chat wiped first (ctl.sh wipe-chat), so no run
// sees an earlier run's conversation with the agent. Scenario 8 runs once.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHANNELS,
  ENV_DIR,
  EXPECTED,
  PROJECT,
  ROOT,
  agentOf,
  createReport,
  githubCallsSince,
  githubSeq,
  interestingLogs,
  matches,
  mention,
  postsSince,
  proxyTurns,
  romeLogs,
  say,
  slack,
  slackSeq,
  sleep,
  summarizeTurns,
  waitForAnswer,
  TEAM,
  USERS,
} from "./lib.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : dflt;
};
const OUT = opt("out");
if (!OUT) throw new Error("--out <dir> is required");
const ONLY = (opt("only", "1,2,3,4,5,6,7,9,10,8")).split(",");
const REPS = Number(opt("reps", "3"));
const WIPE = !args.includes("--no-wipe");
const S = EXPECTED.scenarios;

const envJson = JSON.parse(readFileSync(join(ENV_DIR, `.state-${PROJECT}`, "env.json"), "utf8"));
const meta = {
  product_commit: envJson.commits?.rome ?? envJson.rome?.commit ?? null,
  environment_commit: execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  rome_cloud_commit: envJson.commits?.rome_cloud ?? null,
};
const existing = existsSync(join(OUT, "report.json")) ? JSON.parse(readFileSync(join(OUT, "report.json"), "utf8")) : null;
const R = createReport(OUT, meta);
if (existing) {
  R.report.runs = existing.runs ?? [];
  R.report.scenario8 = existing.scenario8 ?? null;
  R.report.notes = existing.notes ?? [];
  R.report.started = existing.started;
}

function ctl(...a) {
  return execFileSync(join(ENV_DIR, "ctl.sh"), ["--project", PROJECT, ...a], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}
function wipe(channel) {
  if (!WIPE) return;
  try {
    ctl("wipe-chat", "rome-a", CHANNELS[channel] ?? channel);
  } catch (e) {
    R.report.notes.push(`wipe of ${channel} failed: ${String(e.stdout ?? e.message).slice(0, 300)}`);
  }
}

const nameOf = Object.fromEntries(Object.entries(USERS).map(([k, v]) => [v, k]));
const chanName = Object.fromEntries(Object.entries(CHANNELS).map(([k, v]) => [v, k]));

/** Where a post landed relative to the ask. */
function placeOf(p, channel, threadTs) {
  if (p.channel !== channel) return `elsewhere (${chanName[p.channel] ?? p.channel})`;
  if (p.threadTs === threadTs) return "in thread";
  if (!p.threadTs) return "chat top level";
  return `other thread ${p.threadTs}`;
}

function toolsOf(turns) {
  const out = [];
  for (const t of turns) {
    for (const c of t.tool_calls ?? []) {
      let detail = "";
      if (/bash|execute_action|chat_start|chat_send|read|fetch_channel|say|grep|glob/i.test(c.name)) {
        detail = ` ${c.input.replace(/\s+/g, " ").slice(0, 160)}`;
      }
      out.push(`${agentOf(t)}:${c.name}${detail}`);
    }
  }
  return out;
}

/** One ask by one person in one chat, and everything that followed. */
async function ask({ scenario, rep, asker, channel, text, thread_ts, long, check, forbid, checkDesc }) {
  const chan = CHANNELS[channel] ?? channel;
  const seqS = await slackSeq();
  const seqG = await githubSeq();
  const t0 = Date.now();
  const iso0 = new Date(t0 - 2000).toISOString();
  const ev = await mention(asker, channel, text, thread_ts);
  const target = thread_ts ?? ev.ts;
  const inThreadRight = (posts) =>
    matches(posts.filter((p) => p.channel === chan).map((p) => p.text).join("\n"), check, forbid).pass;
  const { posts } = await waitForAnswer({
    seq: seqS,
    since: t0,
    idleMs: long ? 180_000 : 60_000,
    maxMs: long ? 25 * 60_000 : 8 * 60_000,
    doneWhen: long ? (p) => p.length >= 2 && inThreadRight(p) : undefined,
  });
  return record({ scenario, rep, asker, chan, text, target, posts, t0, iso0, seqG, check, forbid, checkDesc, askTs: ev.ts });
}

async function record({ scenario, rep, asker, chan, text, target, posts, t0, iso0, seqG, check, forbid, checkDesc, askTs, extraExchange = [] }) {
  // Let the last requests of the turn finish before reading the proxy.
  await sleep(2000);
  const turns = await proxyTurns(t0);
  const gh = await githubCallsSince(seqG);
  const logs = interestingLogs(romeLogs(iso0));
  const replyText = posts.map((p) => p.text).join("\n");
  const verdict = check ? matches(replyText, check, forbid) : null;
  const places = [...new Set(posts.map((p) => placeOf(p, chan, target)))];
  const first = posts[0] ? Date.parse(posts[0].at) - t0 : null;
  const last = posts.at(-1) ? Date.parse(posts.at(-1).at) - t0 : null;
  const run = {
    scenario: String(scenario),
    rep,
    asker,
    chat: chanName[chan] ?? chan,
    ask_ts: askTs,
    thread_ts: target,
    asked_at: new Date(t0).toISOString(),
    right: verdict ? verdict.pass : null,
    check: verdict,
    check_desc: checkDesc ?? (check ? `every group of ${JSON.stringify(check)} matches the replies${forbid?.length ? `, none of ${JSON.stringify(forbid)}` : ""}` : null),
    posts: posts.length,
    landed: posts.length ? places.join(", ") : "no post",
    landed_detail: posts.map((p) => `${placeOf(p, chan, target)} at +${((Date.parse(p.at) - t0) / 1000).toFixed(1)} s`).join("; ") || "no post",
    first_reply_ms: first,
    final_reply_ms: last,
    usage: summarizeTurns(turns),
    agents: [...new Set(turns.map(agentOf))],
    tools: toolsOf(turns),
    github_calls: gh.length,
    github_paths: gh.slice(0, 40).map((c) => `${c.method} ${c.host}${c.path}${c.graphql ? ` ${c.graphql.query.slice(0, 120)}` : ""} -> ${c.status}`),
    exchange: [
      ...extraExchange,
      { who: asker, where: chanName[chan] ?? chan, text },
      ...posts.map((p) => ({ who: "Rome", where: `${chanName[p.channel] ?? p.channel} ${placeOf(p, chan, target)}`, text: p.text })),
    ],
    requests: turns.map((t) => ({
      at: new Date(t.at).toISOString(),
      agent: agentOf(t),
      model: t.model,
      effort: t.effort,
      input: t.input_tokens,
      output: t.output_tokens,
      cache_read: t.cache_read_input_tokens,
      cache_write: (t.cache_creation_input_tokens ?? 0) + (t.cache_creation_1h_input_tokens ?? 0),
      first_byte_ms: t.first_byte_ms,
      duration_ms: t.duration_ms,
      stop_reason: t.stop_reason,
      tool_calls: t.tool_calls,
      text: t.text,
      last_input: t.last_input,
    })),
    logs: logs.slice(-80),
  };
  if (!posts.length) run.auto_cause = "no post";
  R.report.runs = R.report.runs.filter((x) => !(x.scenario === run.scenario && x.rep === rep && x.asker === asker));
  R.report.runs.push(run);
  R.save();
  console.log(JSON.stringify({ scenario: run.scenario, rep, asker, right: run.right, landed: run.landed, first: first, final: last, cost: run.usage.cost_usd, tools: run.tools.length, gh: gh.length }));
  return run;
}

const reps = [...Array(REPS).keys()].map((i) => i + 1);
const has = (scenario, rep) => R.report.runs.some((x) => x.scenario === String(scenario) && x.rep === rep);
const chans = ["ops", "design", "sales"];

for (const sc of ONLY) {
  if (sc === "1" || sc === "2" || sc === "4" || sc === "6" || sc === "10") {
    const list = sc === "10" ? [["1", "alice"], ["2", "alice"]] : [[sc, ["bob", "cara", "dave"]]];
    for (const [q, who] of list) {
      for (const rep of reps) {
        if (has(sc === "10" ? `10/${q}` : sc, rep)) continue;
        const asker = Array.isArray(who) ? who[(rep - 1) % who.length] : who;
        const channel = chans[(rep - 1) % chans.length];
        wipe(channel);
        await ask({ scenario: sc === "10" ? `10/${q}` : sc, rep, asker, channel, text: S[q].ask, long: S[q].long, check: S[q].check, forbid: S[q].forbid });
      }
    }
  }
  if (sc === "3") {
    for (const part of ["3a", "3b"]) {
      for (const rep of reps) {
        if (has(part, rep)) continue;
        const asker = ["cara", "dave", "emma"][(rep - 1) % 3];
        const channel = chans[(rep - 1) % chans.length];
        wipe(channel);
        await ask({ scenario: part, rep, asker, channel, text: S[part].ask, check: S[part].check, forbid: S[part].forbid });
      }
    }
  }
  if (sc === "5") {
    const s = S["5"];
    for (const rep of reps) {
      if (has("5", rep)) continue;
      const channel = chans[(rep - 1) % chans.length];
      wipe(channel);
      const root = await say(s.root.user, channel, s.root.text);
      const exchange = [{ who: s.root.user, where: channel, text: s.root.text }];
      await say(s.mention.user, channel, s.mention.text, root.ts);
      exchange.push({ who: s.mention.user, where: `${channel} thread`, text: s.mention.text });
      for (const [u, t] of s.chatter) {
        await say(u, channel, t, root.ts);
        exchange.push({ who: u, where: `${channel} thread`, text: t });
      }
      const seqS = await slackSeq();
      const seqG = await githubSeq();
      const t0 = Date.now();
      const iso0 = new Date(t0 - 2000).toISOString();
      const ev = await mention(s.ask.user, channel, s.ask.text, root.ts);
      const { posts } = await waitForAnswer({ seq: seqS, since: t0, idleMs: 120_000, maxMs: 20 * 60_000, doneWhen: (p) => p.length >= 1 && matches(p.map((x) => x.text).join("\n"), s.check, s.forbid).pass });
      await record({ scenario: "5", rep, asker: s.ask.user, chan: CHANNELS[channel], text: s.ask.text, target: root.ts, posts, t0, iso0, seqG, check: s.check, forbid: s.forbid, askTs: ev.ts, extraExchange: exchange });
    }
  }
  if (sc === "7") {
    const s = S["7"];
    for (const rep of reps) {
      if (has("7b", rep)) continue;
      wipe(s.a.channel);
      wipe(s.b.channel);
      const seqS = await slackSeq();
      const seqG = await githubSeq();
      const t0 = Date.now();
      const iso0 = new Date(t0 - 2000).toISOString();
      const batch = await slack("/batch", {
        items: [
          { kind: "mention", team: TEAM, user: USERS[s.a.user], channel: CHANNELS[s.a.channel], text: s.a.ask },
          { kind: "mention", team: TEAM, user: USERS[s.b.user], channel: CHANNELS[s.b.channel], text: s.b.ask },
        ],
      });
      const [ea, eb] = batch.results;
      const done = (p) =>
        ["a", "b"].every((k) => {
          const chan = CHANNELS[s[k].channel];
          return matches(p.filter((x) => x.channel === chan).map((x) => x.text).join("\n"), s[k].check).pass;
        });
      const { posts } = await waitForAnswer({ seq: seqS, since: t0, idleMs: 180_000, maxMs: 30 * 60_000, minPosts: 2, doneWhen: done });
      for (const [k, ev] of [["a", ea], ["b", eb]]) {
        const chan = CHANNELS[s[k].channel];
        const mine = posts.filter((p) => p.channel === chan);
        const run = await record({ scenario: `7${k}`, rep, asker: s[k].user, chan, text: s[k].ask, target: ev.ts, posts: mine, t0, iso0, seqG, check: s[k].check, forbid: s[k].foreign, askTs: ev.ts });
        // The other chat's posts, to see whether an answer crossed.
        const other = posts.filter((p) => p.channel !== chan);
        run.crossed = other.filter((p) => matches(p.text, s[k].check.slice(0, 2)).pass).map((p) => p.text.slice(0, 200));
        run.posts_elsewhere = other.length;
        R.save();
      }
    }
  }
  if (sc === "9") {
    for (const rep of reps) {
      if (has("9", rep)) continue;
      const channel = "general";
      const seqS = await slackSeq();
      const seqG = await githubSeq();
      const t0 = Date.now();
      const iso0 = new Date(t0 - 2000).toISOString();
      const people = ["bob", "cara", "dave", "emma"];
      const exchange = [];
      for (let i = 0; i < 20; i++) {
        const u = people[i % 4];
        const t = `chatter ${rep}.${i + 1}: ${["lunch at noon?", "the build is green again", "who has the projector?", "standup moved to 10:15", "nice work on the release"][i % 5]}`;
        await say(u, channel, t);
        exchange.push({ who: u, where: channel, text: t });
      }
      await sleep(90_000);
      const posts = await postsSince(seqS);
      const run = await record({ scenario: "9", rep, asker: "members", chan: CHANNELS[channel], text: "(20 messages, none addressing the agent)", target: null, posts, t0, iso0, seqG, check: null, forbid: null, askTs: null, extraExchange: exchange });
      run.right = posts.length === 0;
      run.check_desc = "no post from the agent within 90 s of the last message";
      R.save();
    }
  }
  if (sc === "8") {
    const { runScenario8 } = await import("./scenario8.mjs");
    await runScenario8({ R, wipe, ask: null });
  }
}
console.log(`report: ${OUT}/report.md`);
