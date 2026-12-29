import { expect, it, rs } from "@rstest/core";
import type { ModelSessionEvent } from "../../../domain/model-port.js";
import { type OpenCodeStream, runOpenCodeTurn } from "./turn.js";
import type { OpenCodeProcess } from "./worker-process.js";

const model = "qwen/qwen3-32b";
const messages = [
  { role: "system", content: "Rome" },
  { role: "user", content: "Hello" },
];
const body = {
  model,
  messages,
  stream: true,
  stream_options: { include_usage: true },
  max_completion_tokens: 32000,
};
const request = { type: "request", body };
const accepted = { type: "accepted" };
const consumed = { type: "consumed" };
const result = {
  type: "result",
  text: "answer",
  tokens: { input: 10, output: 4, reasoning: 3, cache: { read: 5, write: 2 } },
};

function fixture(
  events: object[],
  stream: OpenCodeStream = async function* () {
    yield "data: [DONE]\n\n";
  },
) {
  const sent: object[] = [];
  const seen: ModelSessionEvent[] = [];
  const stop = new AbortController();
  const owner = new AbortController();
  const call = rs.fn(stream);
  const ack = rs.fn();
  let id = "";
  const worker: OpenCodeProcess = {
    signal: owner.signal,
    sessionID: "ses_test",
    async send(message) {
      if (!sent.length && "id" in message) id = String(message.id);
      sent.push(message);
    },
    async next() {
      const item = events.shift();
      if (!item) return new Promise<never>(() => {});
      return { id, ...item };
    },
  };
  return {
    stop,
    owner,
    sent,
    seen,
    worker,
    call,
    ack,
    run: () =>
      runOpenCodeTurn(worker, {
        model,
        system: "Rome",
        text: "Hello",
        inputId: "original input",
        stream: call,
        stop: stop.signal,
        accepted: ack,
        emit: (event) => seen.push(event),
      }),
  };
}

it("waits for delivery and translates usage without a price estimate", async () => {
  const f = fixture([accepted, request, consumed, { type: "delta", text: "an" }, result]);
  const next = f.worker.next;
  f.worker.next = async () => {
    if (f.call.mock.calls.length) await new Promise<void>((resolve) => setImmediate(resolve));
    return next();
  };
  const terminal = await f.run();
  expect(f.ack).toHaveBeenCalledTimes(1);
  expect(f.call).toHaveBeenCalledTimes(1);
  expect(f.seen).toEqual([
    { type: "input_status", inputId: "original input", state: "consumed" },
    { type: "text_delta", content: "an" },
    { type: "text", content: "answer", turnPhase: "final" },
  ]);
  expect(terminal.accounting).toEqual({
    provider: "opencode",
    model,
    stop: { reason: "completed" },
    context: { usedTokens: 17 },
    usage: {
      inputTokens: 10,
      outputTokens: 7,
      reasoningTokens: 3,
      cacheReadTokens: 5,
      cacheWriteTokens: 2,
    },
  });
  expect(f.sent).toMatchObject([
    { type: "prompt", id: expect.stringMatching(/^msg_[a-f0-9]{64}$/) },
    { type: "chunk" },
    { type: "end" },
  ]);
});

it.each(
  [
    [request],
    [accepted, request, result],
    [accepted, consumed, { ...request, id: "stale" }],
    [accepted, consumed, { ...request, body: { ...body, model: "different" } }],
    [accepted, consumed, { ...request, body: { ...body, tools: [] } }],
    [accepted, consumed, { ...request, body: { ...body, messages: messages.slice().reverse() } }],
    [accepted, consumed, { ...request, body: { ...body, messages: [...messages, ...messages] } }],
    [accepted, accepted],
    [accepted, consumed, consumed],
    [accepted, consumed, { type: "interrupted" }],
  ].map((events) => ({ events })),
)("rejects invalid ownership or request %# before sending", async ({ events }) => {
  const f = fixture(events);
  await expect(f.run()).rejects.toThrow("Unexpected");
  expect(f.call).not.toHaveBeenCalled();
});

it("never pays for a second dispatch", async () => {
  const f = fixture([accepted, consumed, request, request]);
  await expect(f.run()).rejects.toThrow("Unexpected");
  expect(f.call).toHaveBeenCalledTimes(1);
});

it("interrupts after consumption without starting a stopped request", async () => {
  const f = fixture([accepted, request, consumed, { type: "interrupted" }]);
  f.stop.abort();
  expect((await f.run()).accounting?.stop?.reason).toBe("interrupted");
  expect(f.sent).toMatchObject([{ type: "prompt" }, { type: "interrupt" }]);
  expect(f.call).not.toHaveBeenCalled();
});

it("aborts a live stream when the worker dies", async () => {
  let aborted = false;
  const f = fixture([accepted, consumed, request], async function* (_body, signal) {
    yield "first";
    f.owner.abort();
    aborted = signal.aborted;
  });
  await expect(f.run()).rejects.toThrow("did not settle");
  expect(aborted).toBe(true);
  expect(f.sent).toHaveLength(2);
});

it("does not expose the gateway error or retry it", async () => {
  const f = fixture([accepted, consumed, request], async function* () {
    yield "first";
    throw new Error("sensitive upstream payload");
  });
  const next = f.worker.next;
  f.worker.next = async () => {
    if (!f.call.mock.calls.length) return next();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(f.sent.at(-1)).toMatchObject({ type: "interrupt" });
    return { ...f.sent.at(-1), type: "interrupted" };
  };
  expect(await f.run()).toEqual({ type: "error", error: "OpenCode model request failed" });
  expect(f.call).toHaveBeenCalledTimes(1);
});

it("preserves reasoning in prior assistant messages only", async () => {
  const prior = {
    role: "assistant",
    content: "past",
    reasoning_content: "history",
    reasoning_details: [{ type: "reasoning.text", text: "history" }],
  };
  const replay = {
    ...request,
    body: { ...body, messages: [messages[0], messages[1], prior, messages[1]] },
  };
  const f = fixture([accepted, consumed, replay, result]);
  await f.run();
  expect(f.call.mock.calls[0]?.[0].messages).toEqual(replay.body.messages);
  const bad = {
    ...request,
    body: { ...body, messages: [messages[0], { ...messages[1], reasoning: "unexpected" }] },
  };
  await expect(fixture([accepted, consumed, bad]).run()).rejects.toThrow("Unexpected");
});

it("returns a sanitized error only after an upstream refusal is interrupted", async () => {
  const f = fixture([accepted, consumed, request, { type: "interrupted" }], async function* () {
    throw new Error("private");
  });
  expect(await f.run()).toEqual({ type: "error", error: "OpenCode model request failed" });
  expect(f.sent.at(-1)).toMatchObject({ type: "interrupt" });
});

it("keeps partial text on stop", async () => {
  const f = fixture([
    accepted,
    consumed,
    request,
    { type: "delta", text: "partial" },
    { type: "interrupted" },
  ]);
  const next = f.worker.next;
  f.worker.next = async () => {
    if (f.seen.at(-1)?.type === "text_delta") f.stop.abort();
    return next();
  };
  expect(await f.run()).toMatchObject({ content: "partial" });
  expect(f.seen.at(-1)).toMatchObject({ type: "text", content: "partial" });
});

it("keeps an SDK-confirmed complete reply when the trailing stream fails", async () => {
  const f = fixture([accepted, consumed, request, result], async function* () {
    yield "data: {}\r\n\r\ndata: [DO";
    yield "NE]\r\n\r\nignored";
    throw new Error("late");
  });
  const next = f.worker.next;
  f.worker.next = async () => {
    if (f.call.mock.calls.length) await new Promise<void>((r) => setImmediate(r));
    return next();
  };
  expect(await f.run()).toMatchObject({ content: "answer" });
  expect(f.sent.at(-1)).toMatchObject({ type: "end" });
  expect(JSON.stringify(f.sent)).not.toContain("ignored");
  expect(f.seen.filter((e) => e.type === "text")).toHaveLength(1);
});

it("bounds inactivity rather than total turn duration", async () => {
  rs.useFakeTimers();
  try {
    const f = fixture([accepted, consumed, request, { type: "delta", text: "a" }, result]);
    const next = f.worker.next;
    f.worker.next = async () => {
      rs.advanceTimersByTime(70000);
      return next();
    };
    expect(await f.run()).toMatchObject({ content: "answer" });
  } finally {
    rs.useRealTimers();
  }
});

it("interrupts a stalled request and waits for the worker acknowledgement", async () => {
  rs.useFakeTimers();
  try {
    let cancelled = false;
    const f = fixture(
      [accepted, consumed, request, { type: "interrupted" }],
      async function* (_, signal) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => {
            cancelled = true;
            resolve();
          }),
        );
      },
    );
    const next = f.worker.next;
    f.worker.next = async () => {
      if (f.call.mock.calls.length) rs.advanceTimersByTime(120001);
      return next();
    };
    expect(await f.run()).toMatchObject({ type: "error" });
    expect(cancelled).toBe(true);
    expect(f.sent.at(-1)).toMatchObject({ type: "interrupt" });
  } finally {
    rs.useRealTimers();
  }
});

it("splits a large upstream batch on code point boundaries", async () => {
  const large = "x".repeat(262143) + "🌊";
  const f = fixture([accepted, consumed, request, result], async function* () {
    yield large.slice(0, -1);
    yield large.slice(-1) + "\n\ndata: [DONE]\n\n";
  });
  const next = f.worker.next;
  f.worker.next = async () => {
    if (f.call.mock.calls.length) await new Promise<void>((r) => setImmediate(r));
    return next();
  };
  await f.run();
  expect(f.sent).toMatchObject([
    { type: "prompt" },
    { type: "chunk", text: large.slice(0, -2) },
    { type: "chunk", text: "🌊\n\ndata: [DONE]\n\n" },
    { type: "end" },
  ]);
});

it("interrupts rather than ending a truncated SSE response", async () => {
  const f = fixture([accepted, consumed, request], async function* () {
    yield "data: {}\n\ndata: [DON";
  });
  const next = f.worker.next;
  f.worker.next = async () => {
    if (!f.call.mock.calls.length) return next();
    await new Promise<void>((r) => setImmediate(r));
    expect(f.sent.at(-1)).toMatchObject({ type: "interrupt" });
    return { ...f.sent.at(-1), type: "interrupted" };
  };
  expect(await f.run()).toMatchObject({ type: "error" });
});

it("keeps a last persisted delta without streaming it after Stop", async () => {
  const f = fixture([
    accepted,
    consumed,
    request,
    { type: "delta", text: "tail" },
    { type: "interrupted" },
  ]);
  const next = f.worker.next;
  f.worker.next = async () => {
    if (f.call.mock.calls.length) f.stop.abort();
    return next();
  };
  expect(await f.run()).toMatchObject({ content: "tail" });
  expect(f.seen.map((e) => e.type)).toEqual(["input_status", "text"]);
});

it("permits an empty live catalog with a historical tool result", async () => {
  const history = [
    messages[0],
    messages[1],
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "one", type: "function", function: { name: "former", arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "one", content: "denied" },
    messages[1],
  ];
  const f = fixture([
    accepted,
    consumed,
    { ...request, body: { ...body, tools: [], messages: history } },
    result,
  ]);
  expect(await f.run()).toMatchObject({ content: "answer" });
});

it("clears a streamed draft when the upstream cuts off before DONE", async () => {
  const f = fixture(
    [accepted, consumed, request, { type: "delta", text: "draft" }],
    async function* () {
      yield "data: {}\n\n";
    },
  );
  const next = f.worker.next;
  f.worker.next = async () => {
    if (!f.seen.some((e) => e.type === "text_delta")) return next();
    await new Promise<void>((r) => setImmediate(r));
    return { ...f.sent.at(-1), type: "interrupted" };
  };
  expect(await f.run()).toMatchObject({ type: "error" });
  expect(f.seen.at(-1)).toMatchObject({ type: "text", content: "", turnPhase: "commentary" });
});

it.each([
  [
    { choices: [{ usage: { prompt_tokens: 17, completion_tokens: 3 } }] },
    { inputTokens: 17, outputTokens: 3 },
  ],
  [
    {
      usage: {
        prompt_tokens: 17,
        completion_tokens: 3,
        prompt_tokens_details: { cached_tokens: null },
        completion_tokens_details: { reasoning_tokens: null },
      },
    },
    { inputTokens: 17, outputTokens: 3 },
  ],
  [
    {
      usage: {
        prompt_tokens: 17,
        completion_tokens: 3,
        total_tokens: 22,
        prompt_tokens_details: { cached_tokens: 5, cache_write_tokens: 2 },
        completion_tokens_details: { reasoning_tokens: 2 },
      },
    },
    {
      inputTokens: 10,
      cacheReadTokens: 5,
      cacheWriteTokens: 2,
      outputTokens: 5,
      reasoningTokens: 2,
    },
  ],
])("retains the receipt if Stop precedes the SDK token report %#", async (frame, expected) => {
  const f = fixture([accepted, consumed, request], async function* () {
    yield "data: " + JSON.stringify(frame) + "\n\n";
  });
  const send = f.worker.send;
  f.worker.send = async (message, ...args) => {
    await send(message, ...args);
    if ("type" in message && message.type === "chunk") f.stop.abort();
  };
  const next = f.worker.next;
  f.worker.next = async () => {
    if (!f.call.mock.calls.length) return next();
    await new Promise<void>((r) => setImmediate(r));
    return { ...f.sent.at(-1), type: "interrupted" };
  };
  expect(await f.run()).toMatchObject({
    type: "result",
    accounting: { stop: { reason: "interrupted" }, usage: expected },
  });
});

it("preserves SDK detail when a complete gateway receipt lacks cache writes and reasoning", async () => {
  const f = fixture([accepted, consumed, request, result], async function* () {
    yield 'data: {"usage":{"prompt_tokens":17,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":5}}}\n\ndata: [DONE]\n\n';
  });
  expect((await f.run()).accounting?.usage).toEqual({
    inputTokens: 10,
    cacheReadTokens: 5,
    cacheWriteTokens: 2,
    outputTokens: 7,
    reasoningTokens: 3,
  });
});

it("settles DONE even when transport cleanup needs cancellation", async () => {
  const f = fixture([accepted, consumed, request, result], async function* (_, signal) {
    try {
      yield "data: [DONE]\n\n";
    } finally {
      if (!signal.aborted)
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
    }
  });
  expect(await f.run()).toMatchObject({ type: "result", content: "answer" });
});
