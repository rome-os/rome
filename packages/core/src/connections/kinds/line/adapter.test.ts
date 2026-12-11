import { createHmac } from "node:crypto";
import { describe, expect, it } from "@rstest/core";
import type { ChatId } from "@rome-os/app-runtime";
import type { Message } from "../../message.js";
import { LineAdapter, REPLY_TOKEN_MS, splitText } from "./adapter.js";
import { LineApi, LineApiError, type LineOutgoing } from "./api.js";

const SECRET = "secret-of-the-account";
const BOT = "Ubot0000000000000000000000000000";
const USER = "Uuser000000000000000000000000000";
const GROUP = "Cgroup00000000000000000000000000";

function signed(body: object, secret = SECRET) {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  return { bytes, signature: createHmac("sha256", secret).update(bytes).digest("base64") };
}

const SENT_AT = 1_700_000_000_000;

function textEvent(over: Record<string, unknown> = {}) {
  return {
    type: "message",
    timestamp: SENT_AT,
    source: { type: "user", userId: USER },
    replyToken: "reply-1",
    message: { id: "m1", type: "text", text: "hello", quoteToken: "q1" },
    ...over,
  };
}

/** A LINE API that records what Rome sends, and refuses nothing. */
class FakeApi extends LineApi {
  calls: { via: "reply" | "push"; to: string; messages: LineOutgoing[] }[] = [];
  replyRefused = false;
  nameLookups = 0;

  constructor() {
    super({ channelId: "1", channelSecret: SECRET });
  }
  override async displayName() {
    this.nameLookups += 1;
    return "Aiko";
  }
  override async reply(token: string, messages: LineOutgoing[]) {
    if (this.replyRefused)
      throw new LineApiError(400, "/v2/bot/message/reply", "Invalid reply token");
    this.calls.push({ via: "reply", to: token, messages });
    return { sentMessages: messages.map((_, i) => ({ id: `r${i}` })) };
  }
  override async push(to: string, messages: LineOutgoing[]) {
    this.calls.push({ via: "push", to, messages });
    return { sentMessages: messages.map((_, i) => ({ id: `p${i}` })) };
  }
}

function setup() {
  let now = SENT_AT;
  const api = new FakeApi();
  const adapter = new LineAdapter({ api, channelSecret: SECRET, botUserId: BOT, now: () => now });
  const heard: Message[] = [];
  const refused = new Set<string>();
  const deliver = (message: Message) => {
    if (refused.has(message.id)) throw new Error("store is down");
    heard.push(message);
  };
  return { api, adapter, heard, deliver, refused, advance: (ms: number) => (now += ms) };
}

describe("LineAdapter.ingest", () => {
  it("delivers a signed message with its sender's name", async () => {
    const { adapter, heard, deliver } = setup();
    const { bytes, signature } = signed({ destination: BOT, events: [textEvent()] });
    expect(await adapter.ingest(bytes, signature, deliver)).toEqual({ status: 200 });
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({
      id: "m1",
      where: { chatId: USER, kind: "direct" },
      sender: { accountId: USER, name: "Aiko" },
      content: { text: "hello", attachments: [] },
      receivedBy: BOT,
    });
  });

  it("refuses a call signed with another secret, or for another account", async () => {
    const { adapter, heard, deliver } = setup();
    const other = signed({ destination: BOT, events: [textEvent()] }, "another-secret");
    expect(await adapter.ingest(other.bytes, other.signature, deliver)).toEqual({ status: 401 });
    const elsewhere = signed({ destination: "Uother", events: [textEvent()] });
    expect(await adapter.ingest(elsewhere.bytes, elsewhere.signature, deliver)).toEqual({
      status: 401,
    });
    expect(heard).toHaveLength(0);
  });

  it("reports a group message's mentions, the bot by its own id", async () => {
    const { adapter, heard, deliver } = setup();
    const event = textEvent({
      source: { type: "group", groupId: GROUP, userId: USER },
      message: {
        id: "m2",
        type: "text",
        text: "@Rome @Ken hi",
        mention: {
          mentionees: [
            { index: 0, length: 5, type: "user", isSelf: true },
            { index: 6, length: 4, type: "user", userId: "Uken" },
            { index: 11, length: 4, type: "all" },
          ],
        },
      },
    });
    const { bytes, signature } = signed({ destination: BOT, events: [event] });
    await adapter.ingest(bytes, signature, deliver);
    expect(heard[0]).toMatchObject({
      where: { chatId: GROUP, kind: "group" },
      content: { text: "@Rome @Ken hi" },
      mentions: [BOT, "Uken"],
    });
  });

  it("reports an image as an attachment fetched by its message id", async () => {
    const { adapter, heard, deliver } = setup();
    const event = textEvent({ message: { id: "m3", type: "image" } });
    const { bytes, signature } = signed({ destination: BOT, events: [event] });
    await adapter.ingest(bytes, signature, deliver);
    expect(heard[0]?.content).toEqual({ text: "", attachments: [{ type: "image", url: "m3" }] });
  });

  it("asks LINE for a sender's name once", async () => {
    const { api, adapter, heard, deliver } = setup();
    const second = textEvent({ message: { id: "m2", type: "text", text: "two" } });
    const { bytes, signature } = signed({ destination: BOT, events: [textEvent(), second] });
    await adapter.ingest(bytes, signature, deliver);
    expect(heard.map((message) => message.sender.name)).toEqual(["Aiko", "Aiko"]);
    expect(api.nameLookups).toBe(1);
  });

  it("delivers each message once when LINE sends the call again", async () => {
    const { adapter, heard, deliver } = setup();
    const { bytes, signature } = signed({ destination: BOT, events: [textEvent()] });
    await adapter.ingest(bytes, signature, deliver);
    expect(await adapter.ingest(bytes, signature, deliver)).toEqual({ status: 200 });
    expect(heard.map((message) => message.id)).toEqual(["m1"]);
  });

  it("answers 500 when a message fails, and holds back its chat's later messages", async () => {
    const { adapter, heard, deliver, refused } = setup();
    const event = (id: string, source: object) =>
      textEvent({ source, message: { id, type: "text", text: id } });
    const direct = { type: "user", userId: USER };
    const group = { type: "group", groupId: GROUP, userId: USER };
    const { bytes, signature } = signed({
      destination: BOT,
      events: [event("m1", direct), event("m2", direct), event("g1", group)],
    });
    refused.add("m1");
    expect(await adapter.ingest(bytes, signature, deliver)).toEqual({ status: 500 });
    expect(heard.map((message) => message.id)).toEqual(["g1"]);
    refused.clear();
    expect(await adapter.ingest(bytes, signature, deliver)).toEqual({ status: 200 });
    expect(heard.map((message) => message.id)).toEqual(["g1", "m1", "m2"]);
  });

  it("delivers a message once when the same call arrives while it is still delivering", async () => {
    const { adapter, heard } = setup();
    let release = () => {};
    const slow = async (message: Message) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      heard.push(message);
    };
    const { bytes, signature } = signed({ destination: BOT, events: [textEvent()] });
    const first = adapter.ingest(bytes, signature, slow);
    const again = adapter.ingest(bytes, signature, slow);
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    expect(await Promise.all([first, again])).toEqual([{ status: 200 }, { status: 200 }]);
    expect(heard.map((message) => message.id)).toEqual(["m1"]);
  });
});

describe("LineAdapter.send", () => {
  async function heardOne(s: ReturnType<typeof setup>, id = "m1", replyToken = "reply-1") {
    const event = textEvent({
      replyToken,
      message: { id, type: "text", text: "hello", quoteToken: `q-${id}` },
    });
    const { bytes, signature } = signed({ destination: BOT, events: [event] });
    await s.adapter.ingest(bytes, signature, s.deliver);
  }

  it("answers with the reply token while it is good, quoting the message", async () => {
    const s = setup();
    await heardOne(s);
    const receipt = await s.adapter.send(USER as ChatId, { text: "hi", replyToMessageId: "m1" });
    expect(s.api.calls).toEqual([
      { via: "reply", to: "reply-1", messages: [{ type: "text", text: "hi", quoteToken: "q-m1" }] },
    ]);
    expect(receipt).toEqual({ chatId: USER, messageId: "r0" });
  });

  it("pushes once the reply token is spent or too old", async () => {
    const s = setup();
    await heardOne(s);
    await s.adapter.send(USER as ChatId, { text: "one" });
    await s.adapter.send(USER as ChatId, { text: "two" });
    await heardOne(s, "m2", "reply-2");
    s.advance(REPLY_TOKEN_MS);
    await s.adapter.send(USER as ChatId, { text: "three" });
    expect(s.api.calls.map((call) => call.via)).toEqual(["reply", "push", "push"]);
  });

  it("answers with the reply token while the message is still being delivered", async () => {
    const s = setup();
    const answering = async (message: Message) => {
      await s.adapter.send(USER as ChatId, { text: "hi", replyToMessageId: message.id });
    };
    const { bytes, signature } = signed({ destination: BOT, events: [textEvent()] });
    await s.adapter.ingest(bytes, signature, answering);
    expect(s.api.calls).toEqual([
      { via: "reply", to: "reply-1", messages: [{ type: "text", text: "hi", quoteToken: "q1" }] },
    ]);
  });

  it("spends one reply token for each message heard in a burst", async () => {
    const s = setup();
    await heardOne(s, "m1", "reply-1");
    await heardOne(s, "m2", "reply-2");
    await s.adapter.send(USER as ChatId, { text: "one" });
    await s.adapter.send(USER as ChatId, { text: "two" });
    await s.adapter.send(USER as ChatId, { text: "three" });
    expect(s.api.calls.map((call) => [call.via, call.to])).toEqual([
      ["reply", "reply-1"],
      ["reply", "reply-2"],
      ["push", USER],
    ]);
  });

  it("refuses to quote a message whose quote token it no longer holds, calling LINE not at all", async () => {
    const s = setup();
    await heardOne(s);
    await expect(
      s.adapter.send(USER as ChatId, { text: "hi", replyToMessageId: "gone" }),
    ).rejects.toMatchObject({ reason: "reply_unaddressable" });
    expect(s.api.calls).toEqual([]);
  });

  it("pushes when LINE refuses the reply token", async () => {
    const s = setup();
    await heardOne(s);
    s.api.replyRefused = true;
    await s.adapter.send(USER as ChatId, { text: "hi" });
    expect(s.api.calls).toEqual([
      { via: "push", to: USER, messages: [{ type: "text", text: "hi" }] },
    ]);
  });

  it("sends a long text as several messages, five to a call", async () => {
    const s = setup();
    const text = Array.from({ length: 7 }, (_, i) => `${i}`.repeat(4000)).join("\n");
    await s.adapter.send(USER as ChatId, { text });
    expect(s.api.calls.map((call) => call.messages.length)).toEqual([5, 2]);
  });
});

describe("splitText", () => {
  it("cuts at a line break in the second half of a piece", () => {
    expect(splitText(`${"a".repeat(8)}\n${"b".repeat(8)}`, 10)).toEqual([
      "a".repeat(8),
      "b".repeat(8),
    ]);
  });

  it("cuts where it must when no line break falls late enough", () => {
    expect(splitText("a".repeat(25), 10)).toEqual(["a".repeat(10), "a".repeat(10), "a".repeat(5)]);
  });

  it("never cuts an emoji in half", () => {
    expect(splitText(`${"a".repeat(9)}😀b`, 10)).toEqual(["a".repeat(9), "😀b"]);
  });
});
