import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { ModelSessionEvent } from "../../../domain/model-port.js";
import type { OpenCodeProcess } from "./worker-process.js";

const count = z.int().nonnegative();
const content = z.string().max(1_000_000);
// The compatible SDK replays these fields on assistant history only.
const assistant = z.strictObject({
  role: z.literal("assistant"),
  content,
  reasoning: content.optional(),
  reasoning_content: content.optional(),
  reasoning_text: content.optional(),
  reasoning_details: z.array(z.record(z.string(), z.json())).optional(),
  reasoning_opaque: content.optional(),
});
const request = z.strictObject({
  model: z.string(),
  messages: z
    .array(z.union([z.strictObject({ role: z.enum(["system", "user"]), content }), assistant]))
    .min(2),
  stream: z.literal(true),
  stream_options: z.strictObject({ include_usage: z.literal(true) }),
  max_completion_tokens: z.int().positive().max(32000),
});
const id = z.string();
const event = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("accepted"), id }),
  z.strictObject({ type: z.literal("consumed"), id }),
  z.strictObject({ type: z.literal("request"), id, body: request }),
  z.strictObject({ type: z.literal("delta"), id, text: z.string() }),
  z.strictObject({ type: z.literal("interrupted"), id }),
  z.strictObject({
    type: z.literal("result"),
    id,
    text: z.string().min(1),
    tokens: z.strictObject({
      input: count,
      output: count,
      reasoning: count,
      cache: z.strictObject({ read: count, write: count }),
    }),
  }),
]);

/** The parent binds this to one account and exact model. Compatible SSE with a standalone data: [DONE] event; no retries or substitutes. */
export type OpenCodeStream = (
  body: z.infer<typeof request>,
  signal: AbortSignal,
) => AsyncIterable<string>;

interface Turn {
  model: string;
  system: string;
  inputId?: string;
  text: string;
  stream: OpenCodeStream;
  stop: AbortSignal;
  accepted(): void;
  emit(event: ModelSessionEvent): void;
}

function invalid(): never {
  throw new Error("Unexpected OpenCode turn state");
}

/** A rejection ends the worker lifetime. Only a confirmed terminal permits another input. */
export async function runOpenCodeTurn(
  worker: OpenCodeProcess,
  turn: Turn,
): Promise<Extract<ModelSessionEvent, { type: "result" | "error" }>> {
  const { text, model, inputId, stop } = turn;
  const id =
    "msg_" +
    (inputId === undefined ? randomUUID() : createHash("sha256").update(inputId).digest("hex"));
  const lifetime = new AbortController();
  const signal = AbortSignal.any([worker.signal, stop, lifetime.signal]);
  let accepted = false;
  let consumed = false;
  let interrupted = false;
  let body: z.infer<typeof request> | undefined;
  let relay: Promise<void> | undefined;
  let partial = "";
  let upstreamFailed = false;
  const upstream = new AbortController();
  const streamSignal = AbortSignal.any([signal, upstream.signal]);
  let size = 0;
  let rejectTurn!: (error: Error) => void;
  const failure = new Promise<never>((_, reject) => {
    rejectTurn = reject;
  });
  const fail = () => {
    lifetime.abort();
    rejectTurn(new Error("OpenCode turn did not settle"));
  };
  let timer = setTimeout(() => {
    if (!relay || interrupted) return fail();
    upstreamFailed = true;
    interrupt();
  }, 120_000);
  function interrupt() {
    if (!consumed || interrupted) return;
    interrupted = true;
    upstream.abort();
    clearTimeout(timer);
    timer = setTimeout(fail, 10_000);
    worker.send({ type: "interrupt", id }).catch(fail);
  }
  async function forward(body: z.infer<typeof request>) {
    let tailComplete = false;
    try {
      // Stop reading at the protocol boundary, not at transport EOF. Keep
      // enough overlap for a split CRLF delimiter and the canonical event.
      let tail = "\n\n";
      let high = "";
      for await (const part of turn.stream(body, streamSignal)) {
        if (streamSignal.aborted) return;
        if (!interrupted) timer.refresh();
        size += part.length;
        let chunk = high + part;
        high = /[\uD800-\uDBFF]$/.test(chunk) ? chunk.slice(-1) : "";
        if (high) chunk = chunk.slice(0, -1);
        // SSE metadata repeats for every token, not just once per response.
        if (size > 32_000 * 1024) return fail();
        const window = tail + chunk;
        const done = /\r?\n\r?\ndata: ?\[DONE\]\r?\n\r?\n/.exec(window);
        const text = done ? chunk.slice(0, done.index + done[0].length - tail.length) : chunk;
        tail = window.slice(-24);
        for (let start = 0; start < text.length; ) {
          if (streamSignal.aborted) return;
          let end = Math.min(start + 262144, text.length);
          if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
          await worker.send({ type: "chunk", id, text: text.slice(start, end) }).catch(fail);
          start = end;
        }
        if (done) {
          tailComplete = true;
          if (!streamSignal.aborted) await worker.send({ type: "end", id }).catch(fail);
          return;
        }
      }
      if (!streamSignal.aborted) throw new Error("Incomplete OpenCode stream");
    } catch {
      if (streamSignal.aborted || tailComplete) return;
      // Only an acknowledged interrupt can settle a dropped stream.
      upstreamFailed = true;
      interrupt();
    }
  }
  async function run(): Promise<Extract<ModelSessionEvent, { type: "result" | "error" }>> {
    worker.signal.throwIfAborted();
    await worker.send({ type: "prompt", id, text });
    for (;;) {
      const parsed = event.safeParse(await worker.next());
      if (!parsed.success || parsed.data.id !== id || lifetime.signal.aborted) invalid();
      const item = parsed.data;
      if (!interrupted) timer.refresh();
      if (item.type === "accepted") {
        if (accepted) invalid();
        accepted = true;
        turn.accepted();
        continue;
      }
      if (!accepted) invalid();
      switch (item.type) {
        case "consumed":
          if (consumed) invalid();
          consumed = true;
          if (inputId !== undefined)
            turn.emit({ type: "input_status", inputId, state: "consumed" });
          if (stop.aborted) interrupt();
          break;
        case "request": {
          const first = item.body.messages[0];
          const last = item.body.messages.at(-1);
          if (
            body ||
            item.body.model !== model ||
            first.role !== "system" ||
            first.content !== turn.system ||
            item.body.messages.slice(1).some((m) => m.role === "system") ||
            last?.role !== "user" ||
            last.content !== text
          )
            invalid();
          body = item.body;
          break;
        }
        case "delta":
          if (!relay) invalid();
          partial += item.text;
          if (!interrupted) {
            turn.emit({ type: "text_delta", content: item.text });
          }
          break;
        case "interrupted":
        case "result": {
          const stopped = item.type === "interrupted";
          if (!consumed || (stopped ? !interrupted : !relay)) invalid();
          // The SDK confirms stop, usage and idle before result. An upstream
          // tail after [DONE] is not part of the answer.
          upstream.abort();
          if (lifetime.signal.aborted || worker.signal.aborted) invalid();
          if (upstreamFailed && stopped) {
            if (partial) turn.emit({ type: "text", content: partial, turnPhase: "final" });
            return { type: "error", error: "OpenCode model request failed" };
          }
          const content = stopped ? partial : item.text;
          const tokens = stopped ? undefined : item.tokens;
          if (content) turn.emit({ type: "text", content, turnPhase: "final" });
          return {
            type: "result",
            content,
            reasoningEffort: "default",
            accounting: {
              provider: "opencode",
              model,
              stop: { reason: stopped ? "interrupted" : "completed" },
              context: tokens
                ? { usedTokens: tokens.input + tokens.cache.read + tokens.cache.write }
                : undefined,
              usage: {
                inputTokens: tokens?.input ?? 0,
                // OpenCode 2.6.7 counts visible output and reasoning separately.
                outputTokens: tokens ? tokens.output + tokens.reasoning : 0,
                reasoningTokens: tokens?.reasoning,
                cacheReadTokens: tokens?.cache.read ?? 0,
                cacheWriteTokens: tokens?.cache.write ?? 0,
              },
            },
          };
        }
      }
      if (body && consumed && !relay && !signal.aborted) relay = forward(body);
    }
  }
  stop.addEventListener("abort", interrupt, { once: true });
  worker.signal.addEventListener("abort", fail, { once: true });
  try {
    return await Promise.race([run(), failure]);
  } finally {
    clearTimeout(timer);
    lifetime.abort();
    stop.removeEventListener("abort", interrupt);
    worker.signal.removeEventListener("abort", fail);
  }
}
