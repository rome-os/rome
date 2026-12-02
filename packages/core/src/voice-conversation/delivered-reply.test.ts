import { describe, expect, it } from "@rstest/core";
import type { StreamAgentEvent } from "@rome-os/app-runtime";
import type { ReplyEvent } from "./conversation.js";
import { type AddedMessage, gatherDelivered, writtenText } from "./delivered-reply.js";

/** A chat whose added messages the test announces. */
function chat() {
  const listeners = new Set<(message: AddedMessage) => void>();
  return {
    listening: () => listeners.size,
    subscribe: (listener: (message: AddedMessage) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    add(turnId: string, parts: object[], role = "assistant", sessionId = "chat-1") {
      for (const listener of listeners)
        listener({ sessionId, turnId, role, content: JSON.stringify(parts) });
    },
  };
}

/** A turn whose events the test pushes, until it ends. */
function turn(id: string) {
  const events: StreamAgentEvent[] = [];
  let ended = false;
  let wake = () => {};
  return {
    id,
    events: () => ({
      async *[Symbol.asyncIterator]() {
        let next = 0;
        while (true) {
          while (next < events.length) yield events[next++] as StreamAgentEvent;
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    }),
    push(event: StreamAgentEvent) {
      events.push(event);
      wake();
    },
    end() {
      ended = true;
      wake();
    },
  };
}

async function all(events: AsyncIterable<ReplyEvent>): Promise<ReplyEvent[]> {
  const seen: ReplyEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
}

describe("a reply delivered as messages", () => {
  it("says the turn's messages and shows its cards, never its private text", async () => {
    const room = chat();
    const delivered = gatherDelivered("chat-1", room.subscribe);
    // A message can come before the send hands back its turn.
    room.add("t1", [{ type: "text", content: "好的，我来订。" }]);
    const answering = turn("t1");
    const seen = all(delivered.of(answering).events());
    await new Promise((resolve) => setTimeout(resolve, 0));

    answering.push({ type: "text_delta", content: "thinking aloud" });
    answering.push({ type: "tool_use", id: "c1", tool: "mcp__rome__say", input: {} });
    room.add("t1", [
      { type: "reply_to", messageId: "m1", author: "guardian", text: "订票" },
      { type: "text", content: "已订好下午的航班。" },
    ]);
    room.add("t1", [{ type: "widget", appId: "core", ui: {} }]);
    room.add("t2", [{ type: "text", content: "别的对话" }]);
    room.add("t1", [{ type: "text", content: "我自己的话" }], "user");
    // The turn sent to another chat: not this conversation's reply.
    room.add("t1", [{ type: "text", content: "发给任务聊天的话" }], "assistant", "task-chat");
    answering.push({ type: "text", content: "done" });
    answering.end();

    const events = await seen;
    // The messages, in the order they were added, and the turn's events that are not its text.
    expect(events.filter((e) => e.type === "said" || e.type === "shown")).toEqual([
      { type: "said", text: "好的，我来订。" },
      { type: "said", text: "已订好下午的航班。" },
      { type: "shown" },
    ]);
    expect(events.filter((e) => e.type !== "said" && e.type !== "shown")).toEqual([
      { type: "tool_use", id: "c1", tool: "mcp__rome__say", input: {} },
    ]);
    expect(room.listening()).toBe(0);
  });

  it("waits for a card the chat stores after the turn ends", async () => {
    const room = chat();
    const delivered = gatherDelivered("chat-1", room.subscribe);
    const answering = turn("t1");
    let markStored = () => {};
    const stored = new Promise<void>((resolve) => {
      markStored = resolve;
    });
    const seen = all(delivered.of(answering, () => stored).events());
    answering.push({ type: "tool_use", id: "c1", tool: "ask_question", input: {} });
    answering.end();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The turn's stream writes its card a moment after the turn ended.
    room.add("t1", [{ type: "widget", appId: "core", ui: {} }]);
    markStored();
    expect((await seen).filter((e) => e.type === "shown")).toEqual([{ type: "shown" }]);
    expect(room.listening()).toBe(0);
  });

  it("says a message as its call is written, and not again once the chat stores it", async () => {
    const room = chat();
    const delivered = gatherDelivered("chat-1", room.subscribe);
    const answering = turn("t1");
    const seen = all(delivered.of(answering).events());
    const delta = (tool: string, content: string) =>
      answering.push({ type: "tool_input_delta", toolUseId: tool, tool, content });
    // Another tool's input is not said, whatever its fields.
    delta("mcp__rome__chat_start", '{"text": "任务说明"}');
    delta("mcp__rome__say", '{"text": "好的，');
    delta("mcp__rome__say", "明天上午");
    delta("mcp__rome__say", '十点开会。 ", "format": "bubble"}');
    answering.push({ type: "tool_use", id: "mcp__rome__say", tool: "mcp__rome__say", input: {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    room.add("t1", [{ type: "text", content: "好的，明天上午十点开会。" }]);
    room.add("t1", [{ type: "text", content: "另一条。" }]);
    answering.end();

    expect((await seen).filter((e) => e.type === "said" || e.type === "writing")).toEqual([
      { type: "writing", text: "好的，" },
      { type: "writing", text: "明天上午" },
      { type: "writing", text: "十点开会。 " },
      { type: "said", text: "" },
      { type: "said", text: "另一条。" },
    ]);
  });

  it("says the rest of a message the chat stores before the last of its call is read", async () => {
    const room = chat();
    const delivered = gatherDelivered("chat-1", room.subscribe);
    const answering = turn("t1");
    const seen = all(delivered.of(answering).events());
    const delta = (content: string) =>
      answering.push({ type: "tool_input_delta", toolUseId: "c1", tool: "say", content });
    delta('{"text":"今天晴');
    await new Promise((resolve) => setTimeout(resolve, 0));
    room.add("t1", [{ type: "text", content: "今天晴，二十度。" }]);
    delta('，二十度。"}');
    answering.end();

    expect((await seen).filter((e) => e.type === "said" || e.type === "writing")).toEqual([
      { type: "writing", text: "今天晴" },
      { type: "said", text: "，二十度。" },
    ]);
  });

  it("says a message once when the chat stores it before any of its call is read", async () => {
    const room = chat();
    const delivered = gatherDelivered("chat-1", room.subscribe);
    const answering = turn("t1");
    const seen = all(delivered.of(answering).events());
    const delta = (content: string) =>
      answering.push({ type: "tool_input_delta", toolUseId: "c1", tool: "say", content });
    room.add("t1", [{ type: "text", content: "好。" }]);
    delta('{"text":"好');
    delta('。"}');
    answering.end();

    expect((await seen).filter((e) => e.type === "said" || e.type === "writing")).toEqual([
      { type: "said", text: "好。" },
    ]);
  });

  it("says a repeated or retried message once", async () => {
    const room = chat();
    const delivered = gatherDelivered("chat-1", room.subscribe);
    const answering = turn("t1");
    const seen = all(delivered.of(answering).events());
    const call = async (id: string, text: string) => {
      answering.push({
        type: "tool_input_delta",
        toolUseId: id,
        tool: "say",
        content: '{"text":"',
      });
      answering.push({ type: "tool_input_delta", toolUseId: id, tool: "say", content: text });
      answering.push({ type: "tool_input_delta", toolUseId: id, tool: "say", content: '"}' });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    // A word-for-word repeat: the chat stores the message once.
    await call("c1", "好的。");
    room.add("t1", [{ type: "text", content: "好的。" }]);
    await call("c2", "好的。");
    // A call the tool refuses, then its retry: only the retry is stored.
    await call("c3", "明天十点开会。");
    await call("c4", "明天十点开会。");
    room.add("t1", [{ type: "text", content: "明天十点开会。" }]);
    // The same words as another message, stored as a message of its own.
    await call("c5", "好的。");
    room.add("t1", [{ type: "text", content: "好的。" }]);
    answering.end();

    expect((await seen).filter((e) => e.type === "said" || e.type === "writing")).toEqual([
      { type: "writing", text: "好的。" },
      { type: "said", text: "" },
      { type: "writing", text: "明天十点开会。" },
      { type: "said", text: "" },
      { type: "said", text: "好的。" },
    ]);
  });

  it("reads a message call's text only as far as it is whole", () => {
    expect(writtenText('{"replyTo": "m1", "te')).toBeNull();
    expect(writtenText('{"text": "a\\')).toEqual({ text: "a", closed: false });
    expect(writtenText('{"text": "a\\nb\\u00')).toEqual({ text: "a\nb", closed: false });
    expect(writtenText('{"format":"long","text":"say \\"hi\\"\\u4f60"}')).toEqual({
      text: 'say "hi"你',
      closed: true,
    });
  });

  it("stops gathering for a send that started no turn", () => {
    const room = chat();
    const delivered = gatherDelivered("chat-1", room.subscribe);
    expect(room.listening()).toBe(1);
    delivered.stop();
    expect(room.listening()).toBe(0);
  });
});
