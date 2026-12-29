import type { AgentAccounting, AgentTokenUsage } from "@rome-os/app-runtime";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { ModelSessionEvent } from "../../../domain/model-port.js";
import type { RomeToolResult } from "../../../domain/rome-tools.js";
import type { OpenCodeProcess, ToolDefinition } from "./worker-process.js";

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
const fn = z.literal("function");
const name = z.string().regex(/^rome_(actions|skills|ask_user|subagents)_[a-zA-Z0-9_-]+$/);
const call = z.strictObject({
  id: z.string(),
  type: fn,
  // History can include refusals of unregistered tools. Only definitions
  // and live calls authorize execution; current results must match effects.
  function: z.strictObject({ name: z.string(), arguments: content }),
  extra_content: z
    .strictObject({ google: z.strictObject({ thought_signature: content }) })
    .optional(),
});
const request = z.strictObject({
  model: z.string(),
  tools: z
    .array(
      z.strictObject({
        type: fn,
        function: z.strictObject({
          name,
          description: z.string(),
          parameters: z.record(z.string(), z.json()),
          strict: z.literal(false).optional(),
        }),
      }),
    )
    .optional(),
  messages: z
    .array(
      z.union([
        z.strictObject({ role: z.enum(["system", "user"]), content }),
        assistant,
        assistant.extend({
          content: content.nullable(),
          tool_calls: z.array(call).min(1),
        }),
        z.strictObject({ role: z.literal("tool"), tool_call_id: z.string(), content }),
      ]),
    )
    .min(2),
  stream: z.literal(true),
  stream_options: z.strictObject({ include_usage: z.literal(true) }),
  max_completion_tokens: z.int().positive().max(32000),
});
// Keep a parent-side receipt even if the child dies before its terminal IPC.
const receipt = z.object({
  prompt_tokens: count,
  completion_tokens: count,
  total_tokens: count.nullish(),
  prompt_tokens_details: z
    .object({ cached_tokens: count.nullish(), cache_write_tokens: count.nullish() })
    .nullish(),
  completion_tokens_details: z.object({ reasoning_tokens: count.nullish() }).nullish(),
  prompt_cache_hit_tokens: count.nullish(),
  cached_tokens: count.nullish(),
  cache_read_input_tokens: count.nullish(),
  cache_created_input_tokens: count.nullish(),
  reasoning_tokens: count.nullish(),
});
const id = z.string();
const tokens = z.strictObject({
  lastInput: count.optional(),
  input: count,
  output: count,
  reasoning: count,
  cache: z.strictObject({ read: count, write: count }),
});
const event = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("accepted"), id }),
  z.strictObject({ type: z.literal("consumed"), id }),
  z.strictObject({
    type: z.literal("request"),
    id,
    body: request,
    step: z.int().min(2).max(8).optional(),
  }),
  z.strictObject({ type: z.literal("paused"), id, tokens: tokens.optional() }),
  z.strictObject({
    type: z.literal("tool"),
    id,
    callID: z.string(),
    messageID: z.string(),
    name,
    input: z.record(z.string(), z.json()),
  }),
  z.strictObject({ type: z.literal("delta"), id, text: z.string() }),
  z.strictObject({ type: z.literal("interrupted"), id, tokens: tokens.optional() }),
  z.strictObject({
    type: z.literal("blocked"),
    id,
    reason: z.enum([
      "step_limit",
      "invalid_tool_input",
      "empty_response",
      "output_limit",
      "content_filter",
    ]),
    tokens: tokens.optional(),
  }),
  z.strictObject({
    type: z.literal("result"),
    id,
    text: z.string().min(1),
    tokens,
  }),
]);

/** The parent binds this to one account and exact model. Compatible SSE with a standalone data: [DONE] event; no retries or substitutes. */
export type OpenCodeStream = (
  body: z.infer<typeof request>,
  signal: AbortSignal,
) => AsyncIterable<string>;

interface ToolGrant {
  definitions: readonly ToolDefinition[];
  readonly settled: boolean;
  readonly paused: boolean;
  execute(call: unknown, stop: AbortSignal): Promise<RomeToolResult>;
  canRequest(): boolean;
}

interface Turn {
  checkpoint?(accounting: AgentAccounting): void;
  onWorkerDispatch?(): void;
  grant?(inputID: string, signal: AbortSignal): ToolGrant;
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
  // Stop prevents new effects. A dispatched effect must still report its
  // outcome before the worker can acknowledge interruption.
  const grant = turn.grant?.(id, AbortSignal.any([worker.signal, lifetime.signal]));
  let executing = false;
  let step = 0;
  const calls = new Set<string>();
  const effects = new Map<string, { name: string; input: unknown; text: string }>();
  let accepted = false;
  let consumed = false;
  let interrupted = false;
  let body: z.infer<typeof request> | undefined;
  let relay: Promise<void> | undefined;
  let partial = "";
  let upstreamFailed = false;
  const receipts = new Map<number, AgentTokenUsage>();
  let checkpoint: AgentAccounting | undefined;
  function observe(frame: string, round: number) {
    if (!frame.includes('"usage"')) return;
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5))
      .join("\n");
    let value;
    try {
      value = JSON.parse(data);
    } catch {
      return;
    }
    const parsed = receipt.safeParse(value?.usage ?? value?.choices?.[0]?.usage);
    if (!parsed.success) return;
    const r = parsed.data;
    // Same counters as OpenCode 2.6.7 openai-chat: some upstreams bill reasoning separately.
    const cached =
      r.prompt_tokens_details?.cached_tokens ??
      r.prompt_cache_hit_tokens ??
      r.cached_tokens ??
      r.cache_read_input_tokens ??
      0;
    const written =
      r.prompt_tokens_details?.cache_write_tokens ?? r.cache_created_input_tokens ?? 0;
    const reasoning =
      r.completion_tokens_details?.reasoning_tokens ?? r.reasoning_tokens ?? undefined;
    const extra = r.total_tokens === r.prompt_tokens + r.completion_tokens + (reasoning ?? 0);
    const output = r.completion_tokens + (extra ? (reasoning ?? 0) : 0);
    if (cached + written > r.prompt_tokens || (reasoning ?? 0) > output) return;
    receipts.set(round, {
      inputTokens: r.prompt_tokens - cached - written,
      cacheReadTokens: cached,
      cacheWriteTokens: written,
      outputTokens: output,
      reasoningTokens: reasoning,
    });
    const usage: AgentTokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    for (const row of receipts.values()) {
      usage.inputTokens += row.inputTokens;
      usage.cacheReadTokens += row.cacheReadTokens;
      usage.cacheWriteTokens += row.cacheWriteTokens;
      usage.outputTokens += row.outputTokens;
      if (row.reasoningTokens !== undefined)
        usage.reasoningTokens = (usage.reasoningTokens ?? 0) + row.reasoningTokens;
    }
    checkpoint = {
      provider: "opencode",
      model,
      stop: { reason: "error" },
      context: { usedTokens: r.prompt_tokens },
      usage,
    };
    turn.checkpoint?.(checkpoint);
  }
  const upstream = new AbortController();

  let rejectTurn!: (error: Error) => void;
  const failure = new Promise<never>((_, reject) => {
    rejectTurn = reject;
  });
  const fail = () => {
    lifetime.abort();
    rejectTurn(new Error("OpenCode turn did not settle"));
  };
  const watch = () =>
    setTimeout(() => {
      if (!relay || interrupted) return fail();
      upstreamFailed = true;
      interrupt();
    }, 120_000);
  let timer = watch();
  function interrupt() {
    if (!consumed || interrupted) return;
    // The pause path interrupts itself after the SDK persists the card.
    // Do not race it, or abandon an effect without a bounded drain.
    if (executing || grant?.paused) {
      clearTimeout(timer);
      // A dispatched connector call may itself have a 180s timeout.
      timer = setTimeout(fail, executing ? 300_000 : 10_000);
      return;
    }
    interrupted = true;
    upstream.abort();
    clearTimeout(timer);
    timer = setTimeout(fail, 10_000);
    worker.send({ type: "interrupt", id }).catch(fail);
  }
  async function forward(body: z.infer<typeof request>, step: number, complete: () => void) {
    const transport = new AbortController();
    const streamSignal = AbortSignal.any([signal, upstream.signal, transport.signal]);
    let size = 0;
    let pendingFrame = "";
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
        const frames = (pendingFrame + text).split(/\r?\n\r?\n/);
        pendingFrame = frames.pop()!;
        if (pendingFrame.length > 2_000_000) return fail();
        for (const frame of frames) observe(frame, step);
        for (let start = 0; start < text.length; ) {
          if (streamSignal.aborted) return;
          let end = Math.min(start + 262144, text.length);
          if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
          await worker.send({ type: "chunk", id, step, text: text.slice(start, end) }).catch(fail);
          start = end;
        }
        if (done) {
          tailComplete = true;
          if (!streamSignal.aborted) await worker.send({ type: "end", id, step }).catch(fail);
          // A transport's return() can wait for cancellation. DONE settles the relay first.
          complete();
          transport.abort();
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
    await worker.send({ type: "prompt", id, text }, turn.onWorkerDispatch);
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
        case "tool": {
          if (interrupted) break;
          if (
            !grant ||
            !consumed ||
            !relay ||
            calls.has(item.callID) ||
            step >= 8 ||
            !grant.definitions.some((tool) => tool.name === item.name)
          )
            invalid();
          await relay;
          if (interrupted) break;
          worker.signal.throwIfAborted();
          lifetime.signal.throwIfAborted();
          if (partial) {
            turn.emit({ type: "text", content: partial, turnPhase: "commentary" });
            partial = "";
          }
          if (interrupted) break;
          const { name, input, callID, messageID } = item;
          const tool = name.replace(/^rome_(actions|skills|ask_user|subagents)_/, "");
          calls.add(callID);
          turn.emit({ type: "tool_use", id: callID, tool, input });
          if (interrupted) break;
          lifetime.signal.throwIfAborted();
          worker.signal.throwIfAborted();
          let output: RomeToolResult;
          if (grant.paused) {
            output = { isError: true, content: [{ type: "text", text: "Turn paused" }] };
          } else {
            executing = true;
            clearTimeout(timer);
            output = await grant.execute(
              {
                sessionID: worker.sessionID,
                inputID: id,
                messageID,
                callID,
                name,
                input,
              },
              stop,
            );
            clearTimeout(timer);
            timer = watch();
          }
          worker.signal.throwIfAborted();
          if (!grant.settled) invalid();
          turn.emit({
            type: "tool_result",
            toolUseId: callID,
            tool,
            output,
            isError: output.isError,
          });
          // Keep the complete result in Rome. The SDK normalizes empty
          // output and serializes errors as JSON, not plain text.
          let text =
            output.content.map((block) => block.text).join("\n") ||
            (output.isError ? "Tool failed" : "(no tool output)");
          text = text.replace(/\p{Surrogate}/gu, "\uFFFD");
          if (text.length > 1_000_000 || (output.isError && JSON.stringify(text).length > 999_900))
            text = output.isError
              ? "Tool failed; error too large to display"
              : "Tool completed; output too large to display";
          // OpenCode 2.6.7 encodes a thrown plugin error as this JSON tool message.
          const expected = output.isError
            ? JSON.stringify({ error: { type: "unknown", message: text }, content: [] })
            : text;
          effects.set(callID, { name, input, text: expected });
          await worker.send({
            type: "tool_reply",
            id,
            callID,
            messageID,
            error: output.isError === true,
            pause: grant.paused,
            text,
          });
          executing = false;
          if (stop.aborted) interrupt();
          break;
        }
        case "request": {
          const first = item.body.messages[0];
          const last = item.body.messages.at(-1);
          const catalog = grant?.definitions ?? [];
          const tools = item.body.tools ?? [];
          if (
            item.body.model !== model ||
            first.role !== "system" ||
            first.content !== turn.system ||
            item.body.messages.slice(1).some((m) => m.role === "system") ||
            (item.step ?? 1) !== step + 1 ||
            tools.length !== catalog.length ||
            (item.body.tools?.length === 0 && !item.body.messages.some((m) => m.role === "tool")) ||
            catalog.some(
              (t) =>
                !tools.some(
                  ({ function: f }) =>
                    f.name === t.name &&
                    f.description === t.description &&
                    isDeepStrictEqual(t.input, f.parameters),
                ),
            )
          )
            invalid();
          if (!body) {
            if (last?.role !== "user" || last.content !== text) invalid();
          } else {
            if (
              !effects.size ||
              !isDeepStrictEqual(item.body.messages.slice(0, body.messages.length), body.messages)
            )
              invalid();
            const [assistant, ...results] = item.body.messages.slice(body.messages.length);
            if (
              !assistant ||
              !("tool_calls" in assistant) ||
              assistant.tool_calls.length !== effects.size ||
              results.length !== effects.size
            )
              invalid();
            for (const c of assistant.tool_calls) {
              const sent = effects.get(c.id);
              const answer = results.find((m) => m.role === "tool" && m.tool_call_id === c.id);
              if (!sent || sent.name !== c.function.name || !answer || answer.content !== sent.text)
                invalid();
              try {
                if (!isDeepStrictEqual(sent.input, JSON.parse(c.function.arguments))) invalid();
              } catch {
                invalid();
              }
              effects.delete(c.id);
            }
          }
          if (body && partial) {
            turn.emit({ type: "text", content: partial, turnPhase: "commentary" });
            partial = "";
          }
          body = item.body;
          step++;
          relay = undefined;
          break;
        }
        case "delta":
          if (!relay) invalid();
          partial += item.text;
          if (!interrupted) {
            turn.emit({ type: "text_delta", content: item.text });
          }
          break;
        case "blocked":
        case "paused":
        case "interrupted":
        case "result": {
          const stopped = item.type === "interrupted";
          if (
            !consumed ||
            (stopped ? !interrupted : !relay) ||
            (!stopped && Boolean(grant?.paused) !== (item.type === "paused")) ||
            (grant && !grant.settled) ||
            (item.type === "result" && effects.size)
          )
            invalid();
          if (item.type === "result") await relay;
          upstream.abort();
          if (lifetime.signal.aborted || worker.signal.aborted) invalid();
          if (upstreamFailed && partial) {
            turn.emit({ type: "text", content: "", turnPhase: "commentary" });
            partial = "";
          }
          // Only a completed answer is deliverable. A paused tool step
          // has commentary, and a provider-filtered preview is discarded.
          if ((item.type === "paused" || item.type === "blocked") && partial) {
            // An explicit empty block clears WebChat's delta buffer before
            // turn_end could promote the filtered preview to a final reply.
            const filtered = item.type === "blocked" && item.reason === "content_filter";
            turn.emit({ type: "text", content: filtered ? "" : partial, turnPhase: "commentary" });
            partial = "";
          }
          const content = item.type === "result" && !upstreamFailed ? item.text : partial;
          const tokens = item.tokens;
          if (content) turn.emit({ type: "text", content, turnPhase: "final" });
          const reported = {
            provider: "opencode",
            model,
            stop: {
              reason:
                item.type === "blocked" && item.reason === "output_limit"
                  ? "max_tokens"
                  : item.type === "blocked" || upstreamFailed
                    ? "error"
                    : stopped
                      ? "interrupted"
                      : "completed",
            },
            context:
              tokens?.lastInput !== undefined
                ? { usedTokens: tokens.lastInput }
                : step === 1 && tokens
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
          } as const;
          // A receipt can arrive before the child reports tokens, including during Stop.
          const accounting =
            checkpoint &&
            (!tokens ||
              ((stopped || upstreamFailed) &&
                receipts.size === step &&
                (checkpoint.usage.inputTokens +
                  checkpoint.usage.cacheReadTokens +
                  checkpoint.usage.cacheWriteTokens >
                  tokens.input + tokens.cache.read + tokens.cache.write ||
                  checkpoint.usage.outputTokens > tokens.output + tokens.reasoning)))
              ? { ...reported, context: checkpoint.context, usage: checkpoint.usage }
              : reported;
          if (upstreamFailed) {
            return {
              type: "error",
              error: "OpenCode model request failed",
              ...(tokens || checkpoint ? { accounting } : {}),
            };
          }
          if (item.type === "blocked")
            return {
              type: "error",
              error: {
                step_limit: "OpenCode step limit reached",
                output_limit: "OpenCode response reached the output limit",
                empty_response: "OpenCode returned an empty response",
                content_filter: "OpenCode response was filtered",
                invalid_tool_input: "OpenCode rejected tool arguments",
              }[item.reason],
              accounting,
            };
          return { type: "result", content, reasoningEffort: "default", accounting };
        }
      }
      if (body && consumed && !relay && !signal.aborted) {
        // A request can wait for delivery. Check the grant when it leaves Rome.
        if (grant && !grant.canRequest()) invalid();
        const requestBody = body;
        relay = new Promise<void>((resolve) => {
          void forward(requestBody, step, resolve).then(resolve, fail);
        });
      }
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
