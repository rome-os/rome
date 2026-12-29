import { expect, it, rs } from "@rstest/core";
import type { ModelSessionEvent } from "../../../domain/model-port.js";
import { runOpenCodeTurn } from "./turn.js";
const model = "qwen/qwen3-32b";
const name = "rome_actions_probe";
const tools = [
  { type: "function", function: { name, description: "probe", parameters: {}, strict: false } },
];
const messages = [
  { role: "system", content: "Rome" },
  { role: "user", content: "test" },
];
const body = {
  model,
  tools,
  messages,
  stream: true,
  stream_options: { include_usage: true },
  max_completion_tokens: 32000,
};
const request = { type: "request", body };
const tokens = { input: 10, output: 2, cache: { read: 0, write: 0 }, reasoning: 0 };
const tool = { type: "tool", messageID: "message", callID: "first", name, input: {} };
const sibling = { ...tool, callID: "second" };
const paused = { type: "paused", tokens };
const call = { id: "first", type: "function", function: { name, arguments: "{}" } };
const reply = { role: "tool", tool_call_id: "first", content: "found" };
const assistant = { role: "assistant", content: null, tool_calls: [call] };
function follow(answer = reply) {
  return {
    type: "request",
    step: 2,
    body: { ...body, messages: [...messages, assistant, answer] },
  };
}
const end = { type: "result", text: "done", tokens };

function fixture(
  events: Array<{ type: string; [key: string]: unknown }>,
  park = false,
  stopDuring = false,
  stopOn?: "tool_use" | "tool_result",
) {
  const stop = new AbortController();
  const sent: object[] = [];
  const seen: ModelSessionEvent[] = [];
  const inbox = [{ type: "accepted" }, { type: "consumed" }, ...events];
  let id = "";
  let waiting = false;
  const canRequest = rs.fn(() => !waiting);
  const execute = rs.fn(
    async (): Promise<import("../../../domain/rome-tools.js").RomeToolResult> => {
      if (stopDuring) stop.abort();
      waiting = park;
      return {
        content: [{ type: "text" as const, text: park ? '{"pendingApproval":true}' : "found" }],
      };
    },
  );
  const stream = rs.fn(async function* () {
    yield "data: [DONE]\n\n";
  });
  const run = () =>
    runOpenCodeTurn(
      {
        sessionID: "thread",
        signal: new AbortController().signal,
        async send(message) {
          if (!sent.length && "id" in message) id = String(message.id);
          sent.push(message);
        },
        async next() {
          if (!inbox.length) throw new Error("Missing event");
          const item = inbox.shift();
          if (item?.type === "result" || (item?.type === "interrupted" && !stop.signal.aborted))
            await new Promise<void>((r) => setImmediate(r));
          return { id, ...item };
        },
      },
      {
        model,
        system: "Rome",
        text: "test",
        inputId: "one",
        stream,
        stop: stop.signal,
        accepted() {},
        emit: (event) => {
          seen.push(event);
          if (event.type === stopOn) stop.abort();
        },
        grant: () => ({
          definitions: [{ name, description: "probe", input: {} }],
          execute,
          canRequest,
          settled: true,
          get paused() {
            return waiting;
          },
        }),
      },
    );
  return { run, execute, stream, seen, sent, stop, inbox, canRequest };
}

it("checks permission after a model request waits for delivery", async () => {
  const f = fixture([end]);
  f.inbox.splice(1, 1, request, {
    get type() {
      f.canRequest.mockReturnValue(false);
      return "consumed";
    },
  });
  await expect(f.run()).rejects.toThrow("Unexpected OpenCode turn state");
  expect(f.stream).not.toHaveBeenCalled();
});

it("checks a tool round before streaming the next step", async () => {
  const f = fixture([request, tool, follow(), end]);
  expect(await f.run()).toMatchObject({ type: "result", content: "done" });
  expect(f.execute).toHaveBeenCalledWith(
    {
      sessionID: "thread",
      inputID: expect.stringMatching(/^msg_/),
      messageID: "message",
      callID: "first",
      name,
      input: {},
    },
    f.stop.signal,
  );
  expect(f.stream).toHaveBeenCalledTimes(2);
  expect(f.sent).toContainEqual(expect.objectContaining({ type: "chunk", step: 2 }));
});

it("parks on approval and refuses the queued sibling", async () => {
  const f = fixture([request, tool, sibling, paused], true);
  expect(await f.run()).toMatchObject({ type: "result", content: "" });
  expect(f.execute).toHaveBeenCalledTimes(1);
  expect(f.stream).toHaveBeenCalledTimes(1);
  expect(f.seen).toContainEqual(
    expect.objectContaining({ type: "tool_result", toolUseId: "second", isError: true }),
  );
  expect(f.sent).toContainEqual(
    expect.objectContaining({ type: "tool_reply", pause: true, error: true }),
  );
});

it.each(
  [
    [tool],
    [request, paused],
    [request, { ...tool, name: "rome_actions_other" }],
    [request, tool, tool],
    [request, tool, end],
    [request, follow()],
    [request, tool, follow({ ...reply, content: "other" })],
    [request, tool, follow({ ...reply, tool_call_id: "other" })],
    [request, tool, { ...follow(), step: 3 }],
    [{ type: "request", body: { ...body, tools: undefined } }],
  ].map((events) => ({ events })),
)("fails closed on malformed tool exchange %#", async ({ events }) => {
  const f = fixture(events);
  await expect(f.run()).rejects.toThrow("Unexpected");
  expect(f.stream.mock.calls.length).toBeLessThanOrEqual(1);
  expect(f.execute.mock.calls.length).toBeLessThanOrEqual(1);
});

it("settles a dispatched effect before interrupting and never runs a sibling", async () => {
  const f = fixture([request, tool, sibling, { type: "interrupted", tokens }]);
  f.execute.mockImplementationOnce(async () => {
    f.stop.abort();
    return { content: [{ type: "text", text: "ok" }] };
  });
  expect(await f.run()).toMatchObject({
    accounting: { stop: { reason: "interrupted" }, usage: { inputTokens: 10 } },
  });
  expect(f.execute).toHaveBeenCalledTimes(1);
  expect(f.seen.at(-1)).toMatchObject({ type: "tool_result" });
  expect(f.sent.at(-1)).toMatchObject({ type: "interrupt" });
});
it("checks the SDK error envelope and rejects a replacement success", async () => {
  const error = { isError: true, content: [{ type: "text" as const, text: "Not found" }] };
  const refused = fixture([request, tool, follow(), end]);
  refused.execute.mockResolvedValueOnce(error);
  await expect(refused.run()).rejects.toThrow("Unexpected");
  expect(refused.stream).toHaveBeenCalledTimes(1);
  const valid = fixture([
    request,
    tool,
    follow({
      ...reply,
      content: JSON.stringify({ error: { type: "unknown", message: "Not found" }, content: [] }),
    }),
    end,
  ]);
  valid.execute.mockResolvedValueOnce(error);
  expect(await valid.run()).toMatchObject({ type: "result" });
});
it("retains commentary before tools and keeps the bounded error's usage", async () => {
  const f = fixture([
    request,
    { type: "delta", text: "checking" },
    tool,
    { type: "blocked", reason: "invalid_tool_input", tokens },
  ]);
  expect(await f.run()).toMatchObject({
    type: "error",
    accounting: { usage: { inputTokens: 10 } },
  });
  expect(f.seen).toContainEqual({ type: "text", content: "checking", turnPhase: "commentary" });
});

it("does not race a parking reply with Stop", async () => {
  const f = fixture([request, tool, sibling, paused], true, true);
  expect(await f.run()).toMatchObject({
    type: "result",
    accounting: { usage: { inputTokens: 10 } },
  });
  expect(f.sent.at(-1)).toMatchObject({ type: "tool_reply", pause: true });
});
it.each([
  ["", "(no tool output)"],
  ["a\ud800", "a\ufffd"],
  ["x".repeat(1_000_001), "Tool completed; output too large to display"],
])("bounds the worker reply but retains the full result %#", async (raw, content) => {
  const f = fixture([request, tool, follow({ ...reply, content }), end]);
  const output = { content: [{ type: "text" as const, text: raw }] };
  f.execute.mockResolvedValueOnce(output);
  expect(await f.run()).toMatchObject({ type: "result" });
  expect(f.seen).toContainEqual(expect.objectContaining({ type: "tool_result", output }));
});
it("retains the first round usage on a failed follow-up", async () => {
  const f = fixture([request, tool, follow(), { type: "interrupted", tokens }]);
  f.stream
    .mockImplementationOnce(async function* () {
      yield "data: [DONE]\n\n";
    })
    .mockImplementationOnce(async function* () {
      throw new Error("dropped");
    });
  expect(await f.run()).toMatchObject({
    type: "error",
    accounting: { stop: { reason: "error" }, usage: { inputTokens: 10 } },
  });
});

it("waits for a slow dispatched action rather than killing it after ten seconds", async () => {
  rs.useFakeTimers();
  try {
    const f = fixture([request, tool, { type: "interrupted", tokens }]);
    f.execute.mockImplementationOnce(async () => {
      f.stop.abort();
      rs.advanceTimersByTime(181000);
      return { content: [{ type: "text", text: "complete" }] };
    });
    expect(await f.run()).toMatchObject({
      type: "result",
      accounting: { stop: { reason: "interrupted" } },
    });
  } finally {
    rs.useRealTimers();
  }
});

it("separates last context size from all steps billed at the output limit", async () => {
  const f = fixture([
    request,
    tool,
    follow(),
    { type: "blocked", reason: "output_limit", tokens: { ...tokens, lastInput: 7 } },
  ]);
  expect(await f.run()).toMatchObject({
    type: "error",
    accounting: {
      stop: { reason: "max_tokens" },
      context: { usedTokens: 7 },
      usage: { inputTokens: 10 },
    },
  });
});

it("checks Stop from a tool-use listener before dispatch", async () => {
  const f = fixture([request, tool, { type: "interrupted", tokens }], false, false, "tool_use");
  expect(await f.run()).toMatchObject({
    type: "result",
    accounting: { stop: { reason: "interrupted" } },
  });
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.sent.at(-1)).toMatchObject({ type: "interrupt" });
});

it("sends the known outcome before a tool-result listener can interrupt", async () => {
  const f = fixture([request, tool, { type: "interrupted", tokens }], false, false, "tool_result");
  await f.run();
  expect(f.sent.slice(-2)).toMatchObject([
    { type: "tool_reply", text: "found" },
    { type: "interrupt" },
  ]);
});

it("retains trailing commentary and accounts a filtered follow-up", async () => {
  const f = fixture([
    request,
    tool,
    { type: "delta", text: "checking" },
    follow(),
    { type: "blocked", reason: "content_filter", tokens },
  ]);
  expect(await f.run()).toMatchObject({
    type: "error",
    error: "OpenCode response was filtered",
    accounting: { usage: { inputTokens: 10 } },
  });
  expect(f.seen).toContainEqual({ type: "text", turnPhase: "commentary", content: "checking" });
});

it("never promotes a filtered preview to deliverable text", async () => {
  const f = fixture([
    request,
    tool,
    follow(),
    { type: "delta", text: "discard" },
    { type: "blocked", reason: "content_filter", tokens },
  ]);
  expect(await f.run()).toMatchObject({ type: "error" });
  expect(f.seen.filter((e) => e.type === "text")).toEqual([
    { type: "text", content: "", turnPhase: "commentary" },
  ]);
});
it("records trailing text before parking as commentary", async () => {
  const f = fixture([request, tool, { type: "delta", text: "waiting" }, paused], true);
  expect(await f.run()).toMatchObject({ type: "result", content: "" });
  expect(f.seen.at(-1)).toMatchObject({
    type: "text",
    turnPhase: "commentary",
    content: "waiting",
  });
});
