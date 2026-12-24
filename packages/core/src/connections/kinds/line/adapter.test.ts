import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, rs } from "@rstest/core";
import type { ChatId, OutgoingMessage } from "@rome-os/app-runtime";
import { Clock, Effect, Scope } from "effect";
import { TestClock } from "effect/testing";
import { getIncomingAttachmentDirectory } from "../../inbound/attachment-files.js";
import type { Message } from "../../messaging/message.js";
import { LineAdapter, REPLY_TOKEN_MS, splitText } from "./adapter.js";
import type { LineApi, LineOutgoing } from "./api.js";
import { refusal } from "./errors.js";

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
function fakeApi() {
  const unused = () => Effect.die(new Error("not asked in this test"));
  const fake: LineApi & {
    calls: { via: "reply" | "push"; to: string; messages: LineOutgoing[] }[];
    replyRefused: boolean;
  } = {
    calls: [] as { via: "reply" | "push"; to: string; messages: LineOutgoing[] }[],
    replyRefused: false,
    botInfo: unused,
    webhookEndpoint: unused,
    setWebhookEndpoint: unused,
    testWebhook: unused,
    showLoading: unused,
    content: unused,
    reply: (token: string, messages: LineOutgoing[]) =>
      Effect.suspend(() => {
        if (fake.replyRefused) {
          return Effect.fail(refusal(400, "/v2/bot/message/reply", "Invalid reply token"));
        }
        fake.calls.push({ via: "reply", to: token, messages });
        return Effect.succeed({ sentMessages: messages.map((_, i) => ({ id: `r${i}` })) });
      }),
    push: (to: string, messages: LineOutgoing[]) =>
      Effect.sync(() => {
        fake.calls.push({ via: "push", to, messages });
        return { sentMessages: messages.map((_, i) => ({ id: `p${i}` })) };
      }),
  };
  return fake;
}

/** Takes a call as Connections does: reads it, then delivers its messages in
 *  order. The status a drain acted on: 200, 401 for another account's call,
 *  400 for no call, and 500 when a delivery failed. */
async function ingest(
  adapter: Pick<ReturnType<typeof setup>["adapter"], "read">,
  body: Uint8Array,
  signature: string,
  deliver: (message: Message) => void | Promise<void>,
): Promise<{ status: number }> {
  const read = await adapter.read(body, signature);
  if (read === "not_mine") return { status: 401 };
  if (read === "rejected") return { status: 400 };
  try {
    for (const message of read.messages) await deliver(message);
  } catch {
    return { status: 500 };
  }
  return { status: 200 };
}

function setup() {
  const clock = Effect.runSync(TestClock.make().pipe(Scope.provide(Scope.makeUnsafe())));
  const ready = Effect.runPromise(clock.setTime(SENT_AT));
  const onClock = async <A, E>(effect: Effect.Effect<A, E>) => {
    await ready;
    return Effect.runPromise(Effect.provideService(effect, Clock.Clock, clock));
  };
  const api = fakeApi();
  const line = new LineAdapter({ api, channelSecret: SECRET, botUserId: BOT });
  const adapter = {
    read: (body: Uint8Array, signature: string) => onClock(line.read(body, signature)),
    send: (chatId: ChatId, message: OutgoingMessage) => onClock(line.send(chatId, message)),
  };
  const heard: Message[] = [];
  const refused = new Set<string>();
  const deliver = (message: Message) => {
    if (refused.has(message.id)) throw new Error("store is down");
    heard.push(message);
  };
  return {
    api,
    adapter,
    heard,
    deliver,
    refused,
    advance: (ms: number) => onClock(clock.adjust(ms)),
  };
}

describe("LineAdapter.read", () => {
  it("delivers a signed message, naming its sender by id", async () => {
    const { adapter, heard, deliver } = setup();
    const { bytes, signature } = signed({ destination: BOT, events: [textEvent()] });
    expect(await ingest(adapter, bytes, signature, deliver)).toEqual({ status: 200 });
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({
      id: "m1",
      where: { chatId: USER, kind: "direct" },
      sender: { accountId: USER },
      content: { text: "hello", attachments: [] },
      receivedBy: BOT,
    });
    expect(heard[0]?.sender).toEqual({ accountId: USER });
  });

  it("refuses a call signed with another secret, or for another account", async () => {
    const { adapter, heard, deliver } = setup();
    const other = signed({ destination: BOT, events: [textEvent()] }, "another-secret");
    expect(await ingest(adapter, other.bytes, other.signature, deliver)).toEqual({ status: 401 });
    const elsewhere = signed({ destination: "Uother", events: [textEvent()] });
    expect(await ingest(adapter, elsewhere.bytes, elsewhere.signature, deliver)).toEqual({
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
    await ingest(adapter, bytes, signature, deliver);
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
    await ingest(adapter, bytes, signature, deliver);
    expect(heard[0]?.content).toEqual({ text: "", attachments: [{ type: "image", url: "m3" }] });
  });
});

describe("LineAdapter.send", () => {
  async function heardOne(s: ReturnType<typeof setup>, id = "m1", replyToken = "reply-1") {
    const event = textEvent({
      replyToken,
      message: { id, type: "text", text: "hello", quoteToken: `q-${id}` },
    });
    const { bytes, signature } = signed({ destination: BOT, events: [event] });
    await ingest(s.adapter, bytes, signature, s.deliver);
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
    await s.advance(REPLY_TOKEN_MS);
    await s.adapter.send(USER as ChatId, { text: "three" });
    expect(s.api.calls.map((call) => call.via)).toEqual(["reply", "push", "push"]);
  });

  it("answers with the reply token while the message is still being delivered", async () => {
    const s = setup();
    const answering = async (message: Message) => {
      await s.adapter.send(USER as ChatId, { text: "hi", replyToMessageId: message.id });
    };
    const { bytes, signature } = signed({ destination: BOT, events: [textEvent()] });
    await ingest(s.adapter, bytes, signature, answering);
    expect(s.api.calls).toEqual([
      { via: "reply", to: "reply-1", messages: [{ type: "text", text: "hi", quoteToken: "q1" }] },
    ]);
  });

  it("does not take back a spent reply token from a call sent again", async () => {
    const s = setup();
    await heardOne(s, "m1", "reply-1");
    await s.adapter.send(USER as ChatId, { text: "one" });
    await heardOne(s, "m1", "reply-1");
    await heardOne(s, "m2", "reply-2");
    await s.adapter.send(USER as ChatId, { text: "two" });
    expect(s.api.calls.map((call) => [call.via, call.to])).toEqual([
      ["reply", "reply-1"],
      ["reply", "reply-2"],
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

  it("never pushes after a reply LINE answered, whatever the answer held", async () => {
    const s = setup();
    await heardOne(s);
    s.api.reply = (token, messages) =>
      Effect.sync(() => {
        s.api.calls.push({ via: "reply", to: token, messages });
        return null as never;
      });
    await s.adapter.send(USER as ChatId, { text: "hi" });
    expect(s.api.calls.map((call) => call.via)).toEqual(["reply"]);
  });

  it("sends a long text as several messages, five to a call", async () => {
    const s = setup();
    const text = Array.from({ length: 7 }, (_, i) => `${i}`.repeat(4000)).join("\n");
    await s.adapter.send(USER as ChatId, { text });
    expect(s.api.calls.map((call) => call.messages.length)).toEqual([5, 2]);
  });
});

describe("LineAdapter.saveIncomingAttachments", () => {
  it("saves a file in the folder of the account's channel, where its turn may read it", async () => {
    const home = await mkdtemp(join(tmpdir(), "line-adapter-"));
    rs.stubEnv("HOME", home);
    rs.stubEnv("ROME_PROFILE", "line-adapter-test");
    try {
      const api = fakeApi();
      api.content = () => Effect.succeed({ data: Buffer.from("photo"), mimeType: "image/png" });
      const line = new LineAdapter({ api, channelSecret: SECRET, botUserId: BOT });
      const message = {
        channel: "channel-of-the-account",
        direction: "inbound" as const,
        messageId: "m1",
        chatId: USER as ChatId,
        senderId: USER,
        text: "",
        attachments: [{ type: "image" as const, url: "m1" }],
        timestamp: new Date(SENT_AT),
      };
      const [saved] = await Effect.runPromise(line.saveIncomingAttachments(message));
      expect(dirname(saved?.localPath ?? "")).toBe(getIncomingAttachmentDirectory(message));
    } finally {
      rs.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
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
