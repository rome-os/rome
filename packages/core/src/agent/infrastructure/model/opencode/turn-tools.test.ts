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

function fixture(events: object[], park = false) {
  const sent: object[] = [];
  const seen: ModelSessionEvent[] = [];
  const inbox = [{ type: "accepted" }, { type: "consumed" }, ...events];
  let id = "";
  let waiting = false;
  const execute = rs.fn(async () => {
    waiting = park;
    return {
      content: [{ type: "text" as const, text: park ? '{"pendingApproval":true}' : "found" }],
    };
  });
  const stream = rs.fn(async function* () {
    yield "response";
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
          return { id, ...inbox.shift() };
        },
      },
      {
        model,
        system: "Rome",
        text: "test",
        inputId: "one",
        stream,
        stop: new AbortController().signal,
        accepted() {},
        emit: (event) => seen.push(event),
        grant: () => ({
          definitions: [{ name, description: "probe", input: {} }],
          execute,
          canRequest: () => !waiting,
          settled: true,
          get paused() {
            return waiting;
          },
        }),
      },
    );
  return { run, execute, stream, seen, sent };
}

it("checks a tool round before streaming the next step", async () => {
  const f = fixture([request, tool, follow(), end]);
  expect(await f.run()).toMatchObject({ type: "result", content: "done" });
  expect(f.execute).toHaveBeenCalledWith({
    sessionID: "thread",
    inputID: expect.stringMatching(/^msg_/),
    messageID: "message",
    callID: "first",
    name,
    input: {},
  });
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
