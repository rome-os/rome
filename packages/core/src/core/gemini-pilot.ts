import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { createManagedOpenCodeProvider } from "../agent/index.js";
import { getCoreRoot, getProfileDir } from "../paths.js";

const name = "gemini-3.8-flash";
const model = "google/" + name;
const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/" + name;
const count = z.int().nonnegative();
const response = z.object({
  modelVersion: z.literal(name),
  candidates: z
    .array(
      z.object({
        finishReason: z.string(),
        content: z
          .object({
            role: z.literal("model"),
            parts: z
              .array(z.object({ text: z.string(), thought: z.boolean().optional() }))
              .optional(),
          })
          .optional(),
      }),
    )
    .max(1)
    .default([]),
  usageMetadata: z.object({
    promptTokenCount: count,
    totalTokenCount: count,
    thoughtsTokenCount: count.optional(),
    cachedContentTokenCount: count.optional(),
  }),
});
type Generate = (
  system: string,
  messages: { role: string; parts: { text: string }[] }[],
  signal: AbortSignal,
  limit: number,
) => Promise<unknown>;

// A private test profile only. The Google connection never enters worker IPC,
// a stored setting, an app, the action surface, or a model account report.
async function google(input: unknown, signal: AbortSignal): Promise<Generate> {
  if (typeof input !== "string" || !input.length || input.length > 512 || /\s/.test(input))
    throw Error("Invalid connection");
  const headers = { "x-goog-api-key": input, "content-type": "application/json" };
  const metadata = await fetch(endpoint, {
    headers,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    redirect: "error",
  });
  if (!metadata.ok) throw Error("Unavailable");
  const info = await metadata.json();
  if (
    info.name !== "models/" + name ||
    !info.supportedGenerationMethods?.includes("generateContent")
  )
    throw Error("Unavailable");
  return async (system, contents, signal, limit) => {
    const reply = await fetch(endpoint + ":generateContent", {
      method: "POST",
      headers,
      redirect: "error",
      signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents,
        // The non-streaming request must fit the worker watchdog, including thinking.
        generationConfig: {
          maxOutputTokens: Math.min(limit, 8192),
          thinkingConfig: { thinkingLevel: "low" },
        },
      }),
    });
    if (!reply.ok) throw Error("Unavailable");
    return reply.json();
  };
}

export function createGeminiPilot(authorize = google) {
  const models = new Set<string>();
  let active:
    | {
        chats: Set<string>;
        permits: WeakSet<object>;
        revision: string;
        generate: Generate;
        end: AbortController;
      }
    | undefined;
  let pending: AbortController | undefined;
  let timeout: NodeJS.Timeout | undefined;
  function disconnect() {
    clearTimeout(timeout);
    models.clear();
    pending?.abort();
    pending = undefined;
    const old = active;
    active = undefined;
    old?.end.abort();
  }
  async function connect(input: unknown) {
    if (active || pending) return false;
    const end = new AbortController();
    pending = end;
    try {
      const generate = await authorize(input, end.signal);
      if (end.signal.aborted) return false;
      active = { chats: new Set(), permits: new WeakSet(), revision: randomUUID(), generate, end };
      models.add(model);
      timeout = setTimeout(disconnect, 30 * 60_000);
      timeout.unref();
      return true;
    } catch {
      return false;
    } finally {
      if (pending === end) pending = undefined;
    }
  }
  const owner = new AbortController();
  const provider = createManagedOpenCodeProvider({
    signal: owner.signal,
    root: join(getProfileDir(), "gemini-pilot"),
    entry: join(getCoreRoot(), "opencode-worker", "worker.ts"),
    allowed: () => false,
    // A resumed thread or a serializable input id is not permission to spend.
    consumePermit: (permit) => !!permit && active?.permits.delete(permit) === true,
    route(selected) {
      // A warm worker retains its route after disconnect. Keep only the revision there.
      const revision = active?.revision;
      if (!revision || selected !== model) return;
      return {
        model,
        billingScope: revision,
        async *stream(body, stop) {
          const binding = active;
          if (binding?.revision !== revision || body.tools?.length) throw Error("Unavailable");
          const [first, ...rest] = body.messages;
          if (first.role !== "system") throw Error("Expected a system message");
          const contents = rest.map((m) => {
            if (
              (m.role !== "user" && m.role !== "assistant") ||
              typeof m.content !== "string" ||
              "tool_calls" in m
            )
              throw Error("Text only");
            return { role: m.role === "user" ? "user" : "model", parts: [{ text: m.content }] };
          });
          const signal = AbortSignal.any([stop, binding.end.signal]);
          const reply = await binding.generate(
            first.content,
            contents,
            signal,
            body.max_completion_tokens,
          );
          signal.throwIfAborted();
          yield geminiReply(reply);
        },
      };
    },
  });
  return {
    models,
    provider,
    connection: {
      connect,
      disconnect,
      status: () => ({ connected: !!active }),
      revision: () => active?.revision,
      admit(chatId: string, revision: string | undefined) {
        if (!active || revision !== active.revision) return false;
        active.chats.add(chatId);
        return true;
      },
      permit(chatId: string) {
        if (!active?.chats.has(chatId)) return;
        const permit = {};
        active.permits.add(permit);
        return permit;
      },
    },
    close() {
      disconnect();
      owner.abort();
    },
  };
}

export function geminiReply(reply: unknown) {
  const data = response.parse(reply);
  const [candidate] = data.candidates;
  const text = (candidate?.content?.parts ?? [])
    .filter((p) => !p.thought)
    .map((p) => p.text)
    .join("");
  const u = data.usageMetadata;
  const completion = u.totalTokenCount - u.promptTokenCount;
  if (
    completion < 0 ||
    (u.thoughtsTokenCount ?? 0) > completion ||
    (u.cachedContentTokenCount ?? 0) > u.promptTokenCount
  )
    throw Error("Invalid usage");
  const reason =
    candidate?.finishReason === "STOP"
      ? "stop"
      : candidate?.finishReason === "MAX_TOKENS"
        ? "length"
        : "content_filter";
  const base = {
    id: randomUUID(),
    model,
    created: Math.floor(Date.now() / 1000),
    object: "chat.completion.chunk",
  };
  const usage = {
    prompt_tokens: u.promptTokenCount,
    completion_tokens: completion,
    total_tokens: u.totalTokenCount,
    prompt_tokens_details: { cached_tokens: u.cachedContentTokenCount ?? 0 },
    completion_tokens_details: { reasoning_tokens: u.thoughtsTokenCount ?? 0 },
  };
  const chunk = (delta: object, finish_reason: string | null) =>
    "data: " +
    JSON.stringify({
      ...base,
      choices: [{ index: 0, delta, finish_reason }],
      usage: finish_reason ? usage : undefined,
    }) +
    "\n\n";
  return (
    chunk({ role: "assistant", content: reason === "content_filter" ? "" : text }, null) +
    chunk({}, reason) +
    "data: [DONE]\n\n"
  );
}
