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
  candidates: z.tuple([
    z.object({
      finishReason: z.string(),
      content: z.object({
        role: z.literal("model"),
        parts: z.array(z.object({ text: z.string(), thought: z.boolean().optional() })),
      }),
    }),
  ]),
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
  return async (system, contents, signal) => {
    const reply = await fetch(endpoint + ":generateContent", {
      method: "POST",
      headers,
      redirect: "error",
      signal,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents,
        generationConfig: { maxOutputTokens: 2048 },
      }),
    });
    if (!reply.ok) throw Error("Unavailable");
    return reply.json();
  };
}

export function createGeminiPilot(simulate?: Generate) {
  const models = new Set<string>();
  let active: { revision: string; generate: Generate; end: AbortController } | undefined;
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
      const generate = simulate ?? (await google(input, end.signal));
      if (end.signal.aborted) return false;
      active = { revision: randomUUID(), generate, end };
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
    route(selected) {
      const binding = active;
      if (!binding || selected !== model) return;
      return {
        model,
        billingScope: binding.revision,
        async *stream(body, stop) {
          if (active !== binding || body.tools?.length) throw Error("Unavailable");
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
          const data = response.parse(await binding.generate(first.content, contents, signal));
          signal.throwIfAborted();
          const [candidate] = data.candidates;
          const text = candidate.content.parts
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
            candidate.finishReason === "STOP"
              ? "stop"
              : candidate.finishReason === "MAX_TOKENS"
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
          yield chunk({ role: "assistant", content: reason === "stop" ? text : "" }, null) +
            chunk({}, reason) +
            "data: [DONE]\n\n";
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
      status: () => ({ preview: !!simulate, connected: !!active }),
    },
    close() {
      disconnect();
      owner.abort();
    },
  };
}
