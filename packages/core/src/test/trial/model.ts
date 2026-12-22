// The trial's model: it follows a script, and knows of the accounts only what
// Rome's prompt and events say. It stands in for a model, so it shows what
// Rome does with a call and not how a real model picks one.

import { appendFileSync } from "node:fs";

interface Block {
  type: string;
  text?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
}
interface Asked {
  model: string;
  stream?: boolean;
  system?: string | Block[];
  messages: { role: string; content: string | Block[] }[];
  tools?: { name: string }[];
}

type Step = { say: string } | { call: string; input: Record<string, unknown> };

const textOf = (content: string | Block[] | undefined): string =>
  typeof content === "string"
    ? content
    : (content ?? []).map((block) => block.text ?? "").join("\n");

const PLAIN = /<current_message[^>]*>\n([\s\S]*?)\n<\/current_message>/;

/** The action prefix of the connected account that `match` finds in the
 *  prompt's `<connections>` list. */
const prefixOf = (said: string, match: RegExp): string | undefined =>
  said
    .split("\n")
    .filter((line) => line.startsWith("- ") && match.test(line))
    .map((line) => / actions ([\w-]+):\*/.exec(line)?.[1])
    .find(Boolean);

/** What the script says next: `done` holds what the turn's calls answered. */
function script(said: string, turn: string, done: string[], concierge: boolean): Step {
  const asked = (PLAIN.exec(turn)?.[1] ?? turn).trim();
  const run = (action_name: string, json_args: Record<string, unknown>): Step => ({
    call: "mcp__actions__execute_action",
    input: { action_name, json_args },
  });
  const last = done.at(-1) ?? "";

  // The triage agent marks the mail important.
  if (turn.startsWith("Now: ") || turn.includes("The events to triage.")) {
    if (done.length > 0) return { say: "done" };
    const { events } = JSON.parse(turn.slice(turn.lastIndexOf('{\n "events"'))) as {
      events: { id: string; subject?: string; actor?: string }[];
    };
    const items = events.map(({ id, subject, actor }) => ({
      id,
      decision: "important",
      reason: "It has a deadline today.",
      uncertain: false,
      line: `${actor?.replace(/ <.*/, "")}：${subject}`,
    }));
    return { call: "StructuredOutput", input: { items } };
  }

  if (concierge) {
    const say = (text: string): Step => ({ call: "mcp__ask_user__say", input: { text } });
    if (turn.includes("<task_events>")) {
      const cards = [...turn.matchAll(/card id="?([\w-]+)/g)].map((found) => found[1]);
      if (cards[done.length])
        return { call: "mcp__ask_user__card_forward", input: { cardId: cards[done.length] } };
      const told = /answer:?\s*([\s\S]*?)(?:\n<\/|\n- |$)/.exec(turn)?.[1]?.trim();
      return cards.length === 0 && told && done.length === 0 ? say(told) : { say: "done" };
    }
    const alert = turn.split("\n").find((line) => line.startsWith('{"slot":"now"'));
    if (alert && done.length === 0) {
      const { candidates } = JSON.parse(alert) as {
        candidates: { id: string; fingerprint: string; facts: string; target: string }[];
      };
      // It says which mailbox when the prompt lists several, as Rome asks of it.
      const several = said.split("\n").filter((line) => line.startsWith("- google · ")).length > 1;
      const lines = candidates.map(
        ({ facts, target }, at) =>
          `${several ? `你的 ${target} 收到新邮件` : "收到新邮件"}：[${facts}](item:${at + 1})`,
      );
      return {
        call: "mcp__ask_user__brief_publish",
        input: {
          text: lines.join("\n\n"),
          items: candidates.map(({ id, fingerprint }) => ({ id, fingerprint })),
        },
      };
    }
    if (!PLAIN.test(turn)) return { say: "done" };
    if (done.length === 0)
      return {
        call: "mcp__ask_user__chat_start",
        input: { title: asked.slice(0, 24), spokenName: asked.slice(0, 24), brief: asked },
      };
    return done.length === 1 ? say("好，我来办。") : { say: "done" };
  }

  if (/发一封信/.test(asked)) {
    const prefix = prefixOf(said, /工作|work/.test(asked) ? /@acme\.example/ : /yu\.home@/);
    if (!prefix) return { say: "没有找到这个邮箱。" };
    if (done.length === 0)
      return run(`${prefix}:send`, {
        to: [/[\w.]+@[\w.]+\w/.exec(asked)?.[0]],
        subject: "周五的会改到三点",
        body: "Sam，你好：\n\n周五的会改到下午三点，地点不变。\n\nYu",
      });
    return { say: /pending/.test(last) ? "信写好了，等你批准。" : "信已经发出。" };
  }
  if (/approved and executed/.test(asked)) return { say: "信已经发出。" };
  if (/Linear/i.test(asked)) {
    const prefix = prefixOf(said, /· Linear/);
    if (!prefix) return { say: "没有连接 Linear。" };
    return done.length === 0
      ? run(`${prefix}:list_issues`, {})
      : { say: `Linear 里现在有：${/ROM[^"\\]*/.exec(last)?.[0] ?? last}` };
  }
  return { say: `收到：${asked.slice(0, 60)}` };
}

function next(asked: Asked): Step {
  if (process.env.TRIAL_LOG) appendFileSync(process.env.TRIAL_LOG, `${JSON.stringify(asked)}\n`);
  const turns = asked.messages.filter(({ role }) => role !== "system");
  const isResult = ({ content }: { content: string | Block[] }) =>
    typeof content !== "string" && content.some((block) => block.type === "tool_result");
  const from = turns.reduce(
    (found, each, at) => (each.role === "user" && !isResult(each) ? at : found),
    0,
  );
  const done = turns
    .slice(from + 1)
    .filter((each) => each.role === "user")
    .flatMap(({ content }) => (content as Block[]).filter(({ type }) => type === "tool_result"))
    .map((block) => JSON.stringify(block.content));
  return script(
    turns.map(({ content }) => textOf(content)).join("\n"),
    textOf(turns[from]?.content),
    done,
    (asked.tools ?? []).some(({ name }) => name.endsWith("chat_start")),
  );
}

export function answer(asked: Asked): Response {
  const step = next(asked);
  const block =
    "say" in step
      ? { type: "text", text: "" }
      : { type: "tool_use", id: `toolu_${Date.now()}`, name: step.call, input: {} };
  const delta =
    "say" in step
      ? { type: "text_delta", text: step.say }
      : { type: "input_json_delta", partial_json: JSON.stringify(step.input) };
  const stop = "say" in step ? "end_turn" : "tool_use";
  const message = {
    id: `msg_${Date.now()}`,
    type: "message",
    role: "assistant",
    model: asked.model,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 10 },
  };
  if (!asked.stream)
    return Response.json({
      ...message,
      stop_reason: stop,
      content: ["say" in step ? { ...block, text: step.say } : { ...block, input: step.input }],
    });
  const events: [string, object][] = [
    ["message_start", { message: { ...message, content: [], stop_reason: null } }],
    ["content_block_start", { index: 0, content_block: block }],
    ["content_block_delta", { index: 0, delta }],
    ["content_block_stop", { index: 0 }],
    [
      "message_delta",
      { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } },
    ],
    ["message_stop", {}],
  ];
  return new Response(
    events
      .map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
