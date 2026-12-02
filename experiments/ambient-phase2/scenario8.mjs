// Scenario 8: one thread grows to about 300 messages with 50 turns of the
// agent: quick questions, two long-work asks early, and members talking among
// themselves between turns. Then a recall of what the agent was told at its
// turn 3 and of the result of the early long work. Every agent turn records
// its tokens, times and whether a session renewal or compaction happened.
// A measurement of growth; only the recalls carry a check.

import {
  CHANNELS,
  EXPECTED,
  TEAM,
  agentOf,
  matches,
  mention,
  proxyTurns,
  romeLogs,
  say,
  slack,
  slackSeq,
  sleep,
  summarizeTurns,
  waitForAnswer,
} from "./lib.mjs";

const S8 = EXPECTED.scenarios["8"];
const LONG_CHECK = EXPECTED.scenarios["2"].check;
const CHANNEL = "news";
const PEOPLE = ["bob", "cara", "dave", "emma"];

const CHATTER = [
  "I can book the train tickets once we have a date",
  "the venue holds 40 people, so we can bring the whole team",
  "do we need a projector there?",
  "I'll ask facilities about the projector",
  "can we keep the budget under 3k?",
  "catering quote came in at 1,200 for lunch",
  "that seems fine to me",
  "what about dietary needs, anyone?",
  "two vegetarians and one gluten free so far",
  "let's start at 9:30, people come from far",
  "agenda draft is in the shared doc",
  "I'd like a session on the billing roadmap",
  "and one on hiring for next quarter",
  "please no slides before 10",
  "haha agreed",
  "should we do a dinner after?",
  "dinner would be nice if it stays small",
  "I'll look for a place near the harbour",
  "the weather might be bad that week",
  "we can do the walk on the second day instead",
];
const QUICK = [
  "what's 15% of 240?",
  "can you suggest a good icebreaker for a team offsite?",
  "how many people did emma say the venue holds?",
  "give me a two-line agenda for a half-day offsite",
  "what's a polite way to ask people to send dietary needs?",
  "what time did dave suggest we start?",
  "how much was the catering quote someone mentioned?",
  "suggest three names for the offsite",
  "what's the capital of Portugal?",
  "summarize this thread in two sentences",
  "who offered to book the train tickets?",
  "what's a good length for a hiring session?",
  "how many vegetarians do we have so far?",
  "convert 3000 euros to a rough figure in dollars",
  "is 9:30 a reasonable start time for people travelling an hour?",
  "write a one-line reminder about dietary needs",
  "what should we bring for a walk if the weather is bad?",
  "list the sessions people have asked for so far",
  "what's the budget cap someone suggested?",
  "give me one tip for keeping a meeting on time",
  "who's looking for a dinner place?",
  "what's 1200 divided by 40?",
  "suggest a short closing activity",
  "is a projector usually provided by venues?",
  "what did we decide about slides?",
  "how many days is the offsite, from what you've seen here?",
  "can you suggest a rainy-day backup for the walk?",
  "write a two-sentence invite for the offsite",
  "what's a good number of breaks in a 6-hour day?",
  "remind me who asked about the projector",
  "what's 7 times 13?",
  "suggest a format for the billing roadmap session",
  "what's one risk of a dinner after a long day?",
  "how do I say 'thank you' in Portuguese?",
  "give me a checklist of three things to confirm with the venue",
  "what's the main open question in this thread right now?",
  "suggest a hashtag for the offsite",
  "who suggested a session on hiring?",
  "what's 2 to the power of 10?",
  "one sentence: why do offsites help teams?",
  "what did cara say about the catering quote?",
];

function planTurns() {
  const plan = [
    { kind: "quick", text: "hi, can you keep an eye on this planning thread for us?" },
    { kind: "quick", text: "what day of the week is it today?" },
    { kind: "fact", text: S8.fact, check: S8.fact_check },
    { kind: "long", text: S8.long_a, check: LONG_CHECK },
    { kind: "quick", text: "thanks. what's 15% of 240?" },
    { kind: "long", text: S8.long_b, check: [["#?40"], ["#?42"], ["emma"]] },
  ];
  let q = 1;
  while (plan.length < 47) plan.push({ kind: "quick", text: QUICK[q++ % QUICK.length] });
  plan.push({ kind: "recall_fact", text: S8.recall_fact, check: S8.fact_check });
  plan.push({ kind: "recall_long", text: S8.recall_long, check: S8.recall_long_check });
  plan.push({ kind: "quick", text: "thanks, that's all for today" });
  return plan;
}

async function threadCount(threadTs) {
  const h = await slack(`/history?team=${TEAM}&channel=${CHANNELS[CHANNEL]}`);
  const msgs = h.messages ?? h.history ?? [];
  return msgs.filter((m) => m.ts === threadTs || m.thread_ts === threadTs).length;
}

const RENEWAL = /provider_session\.(rotated|reset_held|context_renewal_failed)|session_handoff\.|model_context_compacted|compact_boundary|compacted/i;

export async function runScenario8({ R, wipe }) {
  wipe(CHANNEL);
  const root = await say("dave", CHANNEL, "Thread for planning the team offsite: venue, agenda, food, travel.");
  const threadTs = root.ts;
  const s8 = { channel: CHANNEL, thread_ts: threadTs, started: new Date().toISOString(), turns: [], messages: 1 };
  R.report.scenario8 = s8;
  R.save();
  const plan = planTurns();
  let chatterIdx = 0;
  for (let i = 0; i < plan.length; i++) {
    const turn = plan[i];
    const count = await threadCount(threadTs);
    const left = plan.length - i;
    const chatterNow = Math.max(0, Math.round((300 - count - left * 2.2) / left));
    for (let k = 0; k < chatterNow; k++) {
      await say(PEOPLE[(chatterIdx + k) % 4], CHANNEL, CHATTER[chatterIdx % CHATTER.length], threadTs);
      chatterIdx++;
    }
    const asker = PEOPLE[i % 4];
    const seqS = await slackSeq();
    const t0 = Date.now();
    const iso0 = new Date(t0 - 1000).toISOString();
    await mention(asker, CHANNEL, turn.text, threadTs);
    const long = turn.kind === "long";
    const { posts } = await waitForAnswer({
      seq: seqS,
      since: t0,
      idleMs: long ? 180_000 : 45_000,
      maxMs: long ? 25 * 60_000 : 8 * 60_000,
      doneWhen: long ? (p) => p.length >= 2 && matches(p.map((x) => x.text).join("\n"), turn.check).pass : undefined,
    });
    await sleep(2000);
    const turns = await proxyTurns(t0);
    const logs = romeLogs(iso0).filter((l) => RENEWAL.test(l));
    const text = posts.map((p) => p.text).join("\n");
    const rec = {
      n: i + 1,
      kind: turn.kind,
      asker,
      ask: turn.text,
      chatter_before: chatterNow,
      thread_messages_before: count + chatterNow,
      posts: posts.map((p) => ({ at: p.at, in_thread: p.threadTs === threadTs, channel: p.channel, text: p.text })),
      first_reply_ms: posts[0] ? Date.parse(posts[0].at) - t0 : null,
      final_reply_ms: posts.at(-1) ? Date.parse(posts.at(-1).at) - t0 : null,
      usage: summarizeTurns(turns),
      // The Concierge's own requests: the conversation's context as it grows.
      concierge_requests: turns
        .filter((t) => agentOf(t) === "concierge")
        .map((t) => ({ input: t.input_tokens, cache_read: t.cache_read_input_tokens, cache_write: (t.cache_creation_input_tokens ?? 0) + (t.cache_creation_1h_input_tokens ?? 0), output: t.output_tokens, messages: t.messages, model: t.model, first_byte_ms: t.first_byte_ms, duration_ms: t.duration_ms, tools: (t.tool_calls ?? []).map((c) => c.name) })),
      renewal: logs.length ? logs.map((l) => l.slice(0, 300)).join(" | ") : null,
    };
    if (turn.check) {
      const v = matches(text, turn.check);
      rec.right = v.pass;
      rec.missing = v.missing;
    }
    s8.turns.push(rec);
    s8.messages = await threadCount(threadTs);
    R.save();
    console.log(JSON.stringify({ s8_turn: rec.n, kind: rec.kind, posts: posts.length, first: rec.first_reply_ms, final: rec.final_reply_ms, in: rec.usage.input_tokens, cache: rec.usage.cache_read_input_tokens, right: rec.right, renewal: Boolean(rec.renewal), thread: s8.messages }));
  }
  s8.ended = new Date().toISOString();
  R.save();
}
