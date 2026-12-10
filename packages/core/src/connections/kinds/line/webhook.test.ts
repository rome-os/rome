import { createHmac } from "node:crypto";
import { describe, expect, it } from "@rstest/core";
import { type LineMessageEvent, messageOf, parseWebhookBody, signedByLine } from "./webhook.js";

const BOT = "Ubot";

function event(over: Partial<LineMessageEvent> = {}): LineMessageEvent {
  return {
    type: "message",
    timestamp: 1_700_000_000_000,
    source: { type: "user", userId: "Uaiko" },
    message: { id: "m1", type: "text", text: "hello" },
    ...over,
  };
}

describe("signedByLine", () => {
  const body = new TextEncoder().encode('{"destination":"Ubot","events":[]}');
  const signature = createHmac("sha256", "secret").update(body).digest("base64");

  it("accepts LINE's signature under the account's secret", () => {
    expect(signedByLine("secret", body, signature)).toBe(true);
  });

  it("refuses another secret's signature, and a malformed one", () => {
    expect(signedByLine("other", body, signature)).toBe(false);
    expect(signedByLine("secret", body, "not base64!")).toBe(false);
  });
});

describe("parseWebhookBody", () => {
  it("reads LINE's call, and nothing that lacks its destination or events", () => {
    const read = (text: string) => parseWebhookBody(new TextEncoder().encode(text));
    expect(read('{"destination":"Ubot","events":[]}')).toEqual({ destination: BOT, events: [] });
    expect(read('{"events":[]}')).toBeNull();
    expect(read("not json")).toBeNull();
  });
});

describe("messageOf", () => {
  it("reports a one-to-one message in the sender's own chat", () => {
    expect(messageOf(event(), BOT, "Aiko")).toEqual({
      id: "m1",
      where: { chatId: "Uaiko", kind: "direct" },
      sender: { accountId: "Uaiko", name: "Aiko" },
      content: { text: "hello", attachments: [] },
      receivedBy: BOT,
      mentions: [],
      saidAt: new Date(1_700_000_000_000),
      raw: event(),
    });
  });

  it("reports a room message in the room, and the message it quotes", () => {
    const message = messageOf(
      event({
        source: { type: "room", roomId: "Rroom", userId: "Uaiko" },
        message: { id: "m2", type: "text", text: "yes", quotedMessageId: "m1" },
      }),
      BOT,
    );
    expect(message.where).toEqual({ chatId: "Rroom", kind: "group" });
    expect(message.replyTo).toEqual({ messageId: "m1" });
  });

  it("reports a sticker and a location with no text", () => {
    const sticker = messageOf(event({ message: { id: "m3", type: "sticker" } }), BOT);
    expect(sticker.content).toEqual({ text: "", attachments: [{ type: "sticker" }] });
    const place = messageOf(
      event({ message: { id: "m4", type: "location", title: "Office", address: "Tokyo" } }),
      BOT,
    );
    expect(place.content.attachments).toEqual([{ type: "location", caption: "Office, Tokyo" }]);
  });

  it("names no sender when LINE leaves out a group member's id", () => {
    const message = messageOf(event({ source: { type: "group", groupId: "Cg" } }), BOT);
    expect(message.sender).toEqual({ accountId: "" });
  });

  it("reports a mention and a command as the bare command, keeping the mention", () => {
    const message = messageOf(
      event({
        source: { type: "group", groupId: "Cg", userId: "Uaiko" },
        message: {
          id: "m5",
          type: "text",
          text: "@Rome /stop",
          mention: { mentionees: [{ index: 0, length: 5, type: "user", isSelf: true }] },
        },
      }),
      BOT,
    );
    expect(message.content.text).toBe("/stop");
    expect(message.mentions).toEqual([BOT]);
  });

  it("keeps a text with mentions as written when it is more than a command", () => {
    const message = messageOf(
      event({
        message: {
          id: "m6",
          type: "text",
          text: "@Rome please /stop",
          mention: { mentionees: [{ index: 0, length: 5, type: "user", isSelf: true }] },
        },
      }),
      BOT,
    );
    expect(message.content.text).toBe("@Rome please /stop");
  });

  it("says a text with no mentions mentions nobody", () => {
    expect(messageOf(event(), BOT).mentions).toEqual([]);
  });

  it("keeps the address of a file LINE does not hold", () => {
    const message = messageOf(
      event({
        message: {
          id: "m7",
          type: "image",
          contentProvider: { type: "external", originalContentUrl: "https://example.com/a.jpg" },
        },
      }),
      BOT,
    );
    expect(message.content.attachments).toEqual([
      { type: "image", url: "https://example.com/a.jpg" },
    ]);
  });
});
