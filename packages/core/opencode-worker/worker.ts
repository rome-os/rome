// OpenCode can recover work as soon as the host opens. Only the parent may
// authorize a start and relay a model request. See docs/domains/agents.md.
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Plugin } from "@opencode/plugin";
import { OpenCode, type OpenCodeEvent } from "@opencode/sdk";
import { z } from "zod";

const id = z.string().regex(/^msg_[a-zA-Z0-9_-]{1,100}$/);
const step = z.int().min(1).max(8).optional();
const definition = z.strictObject({
  name: z
    .string()
    .regex(/^rome_(actions|skills|ask_user|subagents)_[a-zA-Z0-9_-]+$/)
    .max(64),
  description: z.string().max(32768),
  input: z.record(z.string(), z.json()),
});
const command = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("open"),
    sessionID: z.string().regex(/^ses_[a-z0-9-]{1,80}$/),
    resume: z.boolean(),
    tools: z.array(definition).max(128).default([]),
    system: z.string().min(1).max(1_000_000),
    model: z.string().regex(/^[a-z0-9_-]+\/[a-z0-9_.-]+$/),
  }),
  z.strictObject({ type: z.literal("prompt"), id, text: z.string().min(1).max(1_000_000) }),
  z.strictObject({ type: z.literal("interrupt"), id }),
  z.strictObject({
    type: z.literal("tool_reply"),
    id,
    callID: z.string(),
    messageID: z.string(),
    text: z.string().max(1_000_000),
    error: z.boolean(),
    pause: z.boolean(),
  }),
  z.strictObject({ type: z.literal("chunk"), id, step, text: z.string().max(262144) }),
  z.strictObject({ type: z.literal("end"), id, step }),
  z.strictObject({ type: z.literal("close") }),
]);
type Command = z.infer<typeof command>;
type Reply = Extract<Command, { type: "tool_reply" }>;
interface Invocation {
  name: string;
  messageID: string;
  input: unknown;
}
interface Turn {
  round: number;
  messageID?: string;
  paused?: boolean;
  blocked?:
    | "invalid_tool_input"
    | "step_limit"
    | "empty_response"
    | "output_limit"
    | "content_filter";
  followup?: boolean;
  complete?: boolean;
  names: Map<string, string>;
  recorded: Map<string, Invocation>;
  pending: Map<string, Invocation & { resolve: (reply: Reply) => void; sent: boolean }>;
  id: string;
  sent: boolean;
  delivered: boolean;
  stopped: boolean;
  stopRequested?: boolean;
  accepted?: Promise<void>;
  stream?: ReadableStreamDefaultController<Uint8Array>;
  text: string[];
  tokens?: Extract<OpenCodeEvent, { type: "session.step.ended" }>["data"]["tokens"] & {
    lastInput?: number;
  };
}

function accumulate(turn: Turn, t: Turn["tokens"]) {
  if (!t) return;
  if (!turn.tokens) turn.tokens = structuredClone(t);
  else {
    turn.tokens.input += t.input;
    turn.tokens.output += t.output;
    turn.tokens.reasoning += t.reasoning;
    turn.tokens.cache.read += t.cache.read;
    turn.tokens.cache.write += t.cache.write;
  }
  if (turn.round > 1) turn.tokens.lastInput = t.input + t.cache.read + t.cache.write;
}

let host: OpenCode.Interface | undefined;
let current: Turn | undefined;
let closing = false;
let ready = false;
const dispatched = new Set<string>();
const used = new Set<string>();
const seen = new Set<string>();

function fail(): never {
  // SDK exceptions may include a prompt, tool arguments or request headers.
  process.exit(1);
}

function emit(message: object) {
  if (!process.send || !process.connected) fail();
  process.send(message, (error: Error | null) => {
    if (error) fail();
  });
}

// A plugin callback and the SDK event can arrive in either order. Neither
// alone authorizes the parent to execute a tool.
function match(turn: Turn, callID: string) {
  const plugin = turn.pending.get(callID);
  const record = turn.recorded.get(callID);
  if (!plugin || !record) return;
  if (
    plugin.sent ||
    dispatched.has(callID) ||
    plugin.messageID !== record.messageID ||
    plugin.name !== record.name ||
    turn.stopped ||
    !turn.delivered ||
    turn !== current
  )
    fail();
  // Never authorize a repaired input against different recorded arguments.
  if (!isDeepStrictEqual(plugin.input, record.input) || turn.round >= 8) {
    turn.blocked = turn.round >= 8 ? "step_limit" : "invalid_tool_input";
    turn.pending.delete(callID);
    plugin.resolve({
      type: "tool_reply",
      id: turn.id,
      callID,
      messageID: plugin.messageID,
      text: "Tool call refused",
      error: true,
      pause: false,
    });
    return;
  }
  dispatched.add(callID);
  plugin.sent = true;
  emit({ type: "tool", id: turn.id, callID, ...record });
}

async function start(init: Extract<Command, { type: "open" }>) {
  const { sessionID, model, system, resume } = init;
  const location = { directory: resolve("workspace") };
  const directory = resolve("config");
  await mkdir(directory, { recursive: true });
  await mkdir(location.directory, { recursive: true });
  const baseURL = "https://rome.invalid/v1";
  const reference = { providerID: "rome", id: model };
  const allowed = new Set(init.tools.map((tool) => tool.name));
  if (allowed.size !== init.tools.length) fail();
  const permissions = [
    { action: "*", resource: "*", effect: "deny" as const },
    ...init.tools.map((tool) => ({ action: tool.name, resource: "*", effect: "allow" as const })),
  ];
  const sdk = await OpenCode.create({
    database: { path: resolve("session.sqlite") },
    events: { persist: true },
    instructions: { claude: false },
    models: { fetch: false },
    fs: { filewatcher: false },
    config: {
      directory,
      project: false,
      claude: false,
      content: JSON.stringify({
        automations: false,
        snapshots: false,
        // A parent reply is at most a million UTF-16 code units. Avoid a
        // second, lossy truncation before the parent verifies the follow-up.
        tool_output: { max_lines: 1_000_001, max_bytes: 4_000_000 },
        model: "rome/" + model,
        providers: {
          rome: {
            package: "aisdk:@ai-sdk/openai-compatible",
            settings: { baseURL },
            models: { [model]: {} },
          },
        },
      }),
    },
    plugins: [
      {
        id: "rome",
        async setup(ctx: Plugin.Context) {
          await ctx.session.hook("title", (event) => {
            event.result = "Rome";
          });
          await ctx.session.hook("context", (event) => {
            // SDK continuation prompts are not owner inputs. Never carry
            // them from a blocked answer into the next request.
            event.messages = event.messages.filter(
              (m) => m.role !== "user" || (m.id !== undefined && seen.has(m.id)),
            );
            event.system = [{ type: "text", text: system }];
          });
          await ctx.tool.transform((editor) => {
            for (const tool of editor.list()) editor.remove(tool.id);
            for (const tool of init.tools)
              editor.add({
                ...tool,
                async execute(input, call) {
                  const turn = current;
                  if (
                    !turn ||
                    !turn.sent ||
                    call.codemode ||
                    call.automation ||
                    call.sessionID !== sessionID ||
                    turn.pending.has(call.id)
                  )
                    fail();
                  if (turn.paused || turn.stopped || turn.stopRequested || turn.blocked)
                    throw new Error("Turn stopped");
                  const reply = await new Promise<Reply>((resolve) => {
                    turn.pending.set(call.id, {
                      messageID: call.messageID,
                      name: tool.name,
                      input,
                      resolve,
                      sent: false,
                    });
                    match(turn, call.id);
                  });
                  if (reply.error) throw new Error(reply.text);
                  return { content: reply.text };
                },
              });
          });
        },
      },
    ],
    fetch: async (input: RequestInfo | URL, options?: RequestInit) => {
      const request = new Request(input, options);
      if (request.url !== baseURL + "/chat/completions" || request.method !== "POST")
        return new Response(null, { status: 403 });
      const turn = current;
      if (!turn || turn.pending.size) fail();
      if (turn.stopped) throw new Error("Stopped");
      if (turn.round >= 8) turn.blocked ??= "step_limit";
      // An SDK-side validation failure can skip execute entirely. No new
      // request is allowed for a call the parent never settled.
      if (turn.sent && [...turn.names.keys()].some((key) => !dispatched.has(key)))
        turn.blocked ??= "invalid_tool_input";
      if (turn.paused || turn.blocked || turn.stopRequested) {
        turn.stopped = true;
        setImmediate(() => void sdk.sessions.interrupt({ sessionID, resume: false }).catch(fail));
        return new Promise<Response>((_, reject) => {
          request.signal.addEventListener("abort", () => reject(new Error("Paused")), {
            once: true,
          });
        });
      }
      if (turn.sent && !turn.followup) fail();
      turn.followup = false;
      const round = ++turn.round;
      turn.sent = true;
      await turn.accepted;
      const body = await request.json();
      if (turn !== current || turn.stopped) throw new Error("Stopped");
      if (
        body.model !== model ||
        body.stream !== true ||
        (body.tools?.length ?? 0) !== allowed.size ||
        body.tools?.some((t: { function: { name: string } }) => !allowed.has(t.function.name)) ||
        body.messages?.[0]?.role !== "system" ||
        body.messages[0].content !== system
      )
        fail();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          turn.stream = controller;
        },
        cancel() {
          if (turn.round === round) turn.stream = undefined;
        },
      });
      emit({ type: "request", id: turn.id, body, ...(round > 1 ? { step: round } : {}) });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  host = sdk;
  const session = resume
    ? await sdk.sessions.get({ sessionID })
    : await sdk.sessions.create({ id: sessionID, location, model: reference, permissions });
  if (
    session.id !== sessionID ||
    session.model?.id !== model ||
    session.model.providerID !== "rome" ||
    session.location.directory !== location.directory ||
    (await sdk.sessions.inbox.list({ sessionID })).length
  )
    fail();
  if (resume) {
    await sdk.sessions.update({ sessionID, permissions });
    for await (const event of sdk.experimental.session.log({ sessionID })) {
      if (event.type === "session.tool.input.started") used.add(event.data.id);
      if (event.type === "session.inbox.enqueued") seen.add(event.data.inboxID);
    }
  }
  const events = sdk.events.subscribe()[Symbol.asyncIterator]();
  if ((await events.next()).value?.type !== "server.connected") fail();
  ready = true;
  emit({ type: "ready", sessionID, ...(allowed.size ? { usedIDs: [...used] } : {}) });
  for (;;) {
    const { done, value: event }: IteratorResult<OpenCodeEvent> = await events.next();
    if (done) break;
    if (
      !event.type.startsWith("session.") ||
      !("data" in event) ||
      !event.data ||
      !("sessionID" in event.data) ||
      event.data.sessionID !== sessionID
    )
      continue;
    const turn = current;
    if (event.type === "session.execution.started" && !turn) fail();
    if (!turn) continue;
    await turn.accepted;
    const id = turn.id;
    switch (event.type) {
      case "session.inbox.delivered":
        if (event.data.inboxID !== id || turn.delivered) fail();
        turn.delivered = true;
        emit({ type: "consumed", id });
        if (turn.stopRequested) await dispatch({ type: "interrupt", id });
        break;
      case "session.step.started":
        turn.messageID = event.data.assistantMessageID;
        break;
      case "session.tool.input.started": {
        const data = event.data;
        if (used.has(data.id) || turn.messageID !== data.assistantMessageID) fail();
        if (!allowed.has(data.name)) turn.blocked = "invalid_tool_input";
        used.add(data.id);
        turn.names.set(data.id, data.name);
        break;
      }
      case "session.tool.called": {
        const data = event.data;
        const name = turn.names.get(data.id);
        if (
          !name ||
          data.executed ||
          turn.messageID !== data.assistantMessageID ||
          turn.recorded.has(data.id)
        )
          fail();
        turn.recorded.set(data.id, { messageID: data.assistantMessageID, name, input: data.input });
        match(turn, data.id);
        break;
      }
      case "session.tool.failed":
        if (!turn.stopped && !dispatched.has(event.data.id)) turn.blocked ??= "invalid_tool_input";
        break;
      case "session.text.delta":
        if (!turn.stopped) emit({ type: "delta", id, text: event.data.delta });
        break;
      case "session.text.ended":
        turn.text.push(event.data.text);
        break;
      case "session.step.failed":
        if (event.data.finish === "content-filter") {
          turn.blocked = "content_filter";
          turn.complete = true;
        }
        accumulate(turn, event.data.tokens);
        break;
      case "session.step.ended":
        const usage = event.data.tokens;
        const emptyStop = event.data.finish === "stop" && !turn.text.join("").trim();
        if (
          turn.complete ||
          !(usage.output || usage.reasoning || emptyStop) ||
          !(usage.input || usage.cache.read || usage.cache.write)
        )
          fail();
        if (event.data.finish === "stop" || event.data.finish === "length") {
          turn.complete = true;
          if (event.data.finish === "length")
            turn.blocked ??= [...turn.names.keys()].some((key) => !dispatched.has(key))
              ? "invalid_tool_input"
              : "output_limit";
          else if (emptyStop) turn.blocked ??= "empty_response";
        } else if (event.data.finish === "tool-calls" && (allowed.size || turn.blocked))
          turn.text = [];
        else fail();
        accumulate(turn, usage);
        break;
      case "session.execution.failed":
      case "session.execution.interrupted":
      case "session.execution.succeeded": {
        if (event.type === "session.execution.failed" && turn.blocked !== "content_filter") fail();
        const stopped = event.type === "session.execution.interrupted";
        if (
          !turn.delivered ||
          turn.pending.size > 0 ||
          (!stopped && !turn.complete) ||
          (stopped
            ? !turn.stopped
            : !turn.sent || !turn.tokens || (!turn.text.length && !turn.blocked))
        )
          fail();
        await sdk.experimental.session.wait({ sessionID });
        if ((await sdk.sessions.inbox.list({ sessionID })).length) fail();
        current = undefined;
        emit(
          turn.paused
            ? { type: "paused", id, tokens: turn.tokens }
            : turn.blocked
              ? { type: "blocked", id, reason: turn.blocked, tokens: turn.tokens }
              : stopped
                ? { type: "interrupted", id, tokens: turn.tokens }
                : { type: "result", id, text: turn.text.join(""), tokens: turn.tokens },
        );
        break;
      }
      case "session.compaction.started":
        fail();
    }
  }
  if (!closing) fail();
}

let sessionID: string | undefined;
async function dispatch(message: Command) {
  if (closing) fail();
  if (message.type === "open") {
    if (sessionID) fail();
    sessionID = message.sessionID;
    await start(message).catch(() => {
      if (!closing) fail();
    });
    return;
  }
  if (!sessionID || !host || !ready) fail();
  if (message.type === "close") {
    if (current) fail();
    closing = true;
    await host.close();
    emit({ type: "closed" });
    process.disconnect?.();
    return;
  }
  if (message.type === "prompt") {
    if (current || seen.has(message.id)) fail();
    seen.add(message.id);
    const turn: Turn = {
      id: message.id,
      round: 0,
      names: new Map(),
      recorded: new Map(),
      pending: new Map(),
      sent: false,
      delivered: false,
      stopped: false,
      text: [],
    };
    current = turn;
    turn.accepted = host.sessions
      .prompt({ sessionID, id: message.id, text: message.text, delivery: "queue" })
      .then((ack: { id: string }) => {
        if (ack.id !== message.id) fail();
        emit({ type: "accepted", id: turn.id });
      });
    await turn.accepted;
    return;
  }
  const turn = current;
  if (!turn || message.id !== turn.id) return;
  if (turn.stopped) return;
  if (message.type === "tool_reply") {
    if (turn.stopRequested) return;
    const pending = turn.pending.get(message.callID);
    if (!pending?.sent || pending.messageID !== message.messageID) fail();
    turn.pending.delete(message.callID);
    turn.paused ||= message.pause;
    turn.followup = true;
    pending.resolve(message);
    return;
  }
  if (message.type === "interrupt") {
    // Interrupting before delivery can suppress both SDK terminal events.
    if (!turn.delivered) {
      turn.stopRequested = true;
      return;
    }
    if (!turn.stopped) {
      await turn.accepted;
      if (current !== turn || turn.stopped) return;
      // IPC delivery does not mean the SDK has persisted the callback's
      // result. Drain siblings but stop at fetch once a reply was sent.
      turn.stopRequested = true;
      for (const [callID, pending] of turn.pending) {
        pending.resolve({
          type: "tool_reply",
          id: turn.id,
          callID,
          messageID: pending.messageID,
          error: true,
          pause: false,
          text: "Stopped",
        });
      }
      turn.pending.clear();
      if (turn.followup) return;
      turn.stopped = true;
      await host.sessions.interrupt({ sessionID, resume: false });
    }
    return;
  }
  if (turn.stopped || (message.step ?? 1) !== turn.round) return;
  // The SDK can stop reading at [DONE] before the parent sends EOF.
  if (turn.sent && !turn.stream) return;
  if (!turn.stream) fail();
  if (message.type === "chunk") turn.stream.enqueue(new TextEncoder().encode(message.text));
  else {
    turn.stream.close();
    turn.stream = undefined;
  }
}

if (!process.send) fail();
process.on("disconnect", () => {
  if (!closing) fail();
});
process.on("message", (raw) => {
  const parsed = command.safeParse(raw);
  if (!parsed.success) fail();
  dispatch(parsed.data).catch(fail);
});
