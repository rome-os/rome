// OpenCode can recover work as soon as the host opens. Only the parent may
// authorize a start and relay a model request. See docs/domains/agents.md.
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { OpenCode, type OpenCodeEvent } from "@opencode/sdk";
import { z } from "zod";

const id = z.string().regex(/^msg_[a-zA-Z0-9_-]{1,100}$/);
const command = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("open"),
    sessionID: z.string().regex(/^ses_[a-z0-9-]{1,80}$/),
    resume: z.boolean(),
    system: z.string().min(1).max(1_000_000),
    model: z.string().regex(/^[a-z0-9_-]+\/[a-z0-9_.-]+$/),
  }),
  z.strictObject({ type: z.literal("prompt"), id, text: z.string().min(1).max(1_000_000) }),
  z.strictObject({ type: z.literal("interrupt"), id }),
  z.strictObject({ type: z.literal("chunk"), id, text: z.string().max(262144) }),
  z.strictObject({ type: z.literal("end"), id }),
  z.strictObject({ type: z.literal("close") }),
]);
type Command = z.infer<typeof command>;
interface Turn {
  id: string;
  sent: boolean;
  delivered: boolean;
  stopped: boolean;
  stopRequested?: boolean;
  accepted?: Promise<void>;
  stream?: ReadableStreamDefaultController<Uint8Array>;
  text: string[];
  tokens?: Extract<OpenCodeEvent, { type: "session.step.ended" }>["data"]["tokens"];
}

let host: OpenCode.Interface | undefined;
let current: Turn | undefined;
let closing = false;
let ready = false;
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

async function start(init: Extract<Command, { type: "open" }>) {
  const { sessionID, model, system, resume } = init;
  const location = { directory: resolve("workspace") };
  const directory = resolve("config");
  await mkdir(directory, { recursive: true });
  await mkdir(location.directory, { recursive: true });
  const baseURL = "https://rome.invalid/v1";
  const reference = { providerID: "rome", id: model };
  const permissions = [{ action: "*", resource: "*", effect: "deny" as const }];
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
            event.system = [{ type: "text", text: system }];
          });
          await ctx.tool.transform((editor) => {
            for (const tool of editor.list()) editor.remove(tool.id);
          });
        },
      },
    ],
    fetch: async (input: RequestInfo | URL, options?: RequestInit) => {
      const request = new Request(input, options);
      if (request.url !== baseURL + "/chat/completions" || request.method !== "POST")
        return new Response(null, { status: 403 });
      const turn = current;
      if (!turn || turn.sent) fail();
      if (turn.stopped) throw new Error("Stopped");
      turn.sent = true;
      await turn.accepted;
      const body = await request.json();
      if (turn !== current || turn.stopped) throw new Error("Stopped");
      if (
        body.model !== model ||
        body.stream !== true ||
        body.tools?.length ||
        body.messages?.[0]?.role !== "system" ||
        body.messages[0].content !== system
      )
        fail();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          turn.stream = controller;
        },
        cancel() {
          turn.stream = undefined;
        },
      });
      emit({ type: "request", id: turn.id, body });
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
      if (event.type === "session.inbox.enqueued") seen.add(event.data.inboxID);
    }
  }
  const events = sdk.events.subscribe()[Symbol.asyncIterator]();
  if ((await events.next()).value?.type !== "server.connected") fail();
  ready = true;
  emit({ type: "ready", sessionID });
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
      case "session.text.delta":
        if (!turn.stopped) emit({ type: "delta", id, text: event.data.delta });
        break;
      case "session.text.ended":
        turn.text.push(event.data.text);
        break;
      case "session.step.ended":
        if (event.data.finish !== "stop" || turn.tokens) fail();
        // The SDK reports missing usage as zeroes. A text reply cannot cost zero tokens.
        if (
          !event.data.tokens.output ||
          !(
            event.data.tokens.input ||
            event.data.tokens.cache.read ||
            event.data.tokens.cache.write
          )
        )
          fail();
        turn.tokens = event.data.tokens;
        break;
      case "session.execution.interrupted":
      case "session.execution.succeeded": {
        const stopped = event.type === "session.execution.interrupted";
        if (
          !turn.delivered ||
          (stopped ? !turn.stopped : !turn.sent || !turn.tokens || !turn.text.length)
        )
          fail();
        await sdk.experimental.session.wait({ sessionID });
        if ((await sdk.sessions.inbox.list({ sessionID })).length) fail();
        current = undefined;
        emit(
          stopped
            ? { type: "interrupted", id }
            : { type: "result", id, text: turn.text.join(""), tokens: turn.tokens },
        );
        break;
      }
      case "session.execution.failed":
      case "session.tool.called":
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
    const turn: Turn = { id: message.id, sent: false, delivered: false, stopped: false, text: [] };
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
  if (message.type === "interrupt") {
    // Interrupting before delivery can suppress both SDK terminal events.
    if (!turn.delivered) {
      turn.stopRequested = true;
      return;
    }
    if (!turn.stopped) {
      await turn.accepted;
      if (current !== turn || turn.stopped) return;
      turn.stopped = true;
      await host.sessions.interrupt({ sessionID, resume: false });
    }
    return;
  }
  if (turn.stopped) return;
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
