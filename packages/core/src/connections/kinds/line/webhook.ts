// What LINE posts to the webhook, read into Connections' messages.
// Reference: https://developers.line.biz/en/reference/messaging-api/#webhook-event-objects

import { createHmac, timingSafeEqual } from "node:crypto";
import type { Attachment, ChatId } from "@rome-os/app-runtime";
import type { Message } from "../../message.js";

/** Whether `signature` is LINE's signature of `body` under the account's secret. */
export function signedByLine(secret: string, body: Uint8Array, signature: string): boolean {
  const expected = createHmac("sha256", secret).update(body).digest();
  let given: Buffer;
  try {
    given = Buffer.from(signature, "base64");
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

type LineSource =
  | { type: "user"; userId: string }
  | { type: "group"; groupId: string; userId?: string }
  | { type: "room"; roomId: string; userId?: string };

interface LineMention {
  type: "user" | "all";
  userId?: string;
  isSelf?: boolean;
}

export interface LineMessageEvent {
  type: "message";
  timestamp: number;
  source: LineSource;
  replyToken?: string;
  message: {
    id: string;
    type: string;
    text?: string;
    quoteToken?: string;
    quotedMessageId?: string;
    fileName?: string;
    address?: string;
    title?: string;
    mention?: { mentionees?: LineMention[] };
  };
}

/** The body of one webhook call. */
export interface LineWebhookBody {
  /** The bot's own user id. */
  destination: string;
  events: Array<LineMessageEvent | { type: string }>;
}

export function parseWebhookBody(body: Uint8Array): LineWebhookBody | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body)) as Partial<LineWebhookBody>;
    if (typeof parsed.destination !== "string" || !Array.isArray(parsed.events)) return null;
    return parsed as LineWebhookBody;
  } catch {
    return null;
  }
}

export function isMessageEvent(event: { type: string }): event is LineMessageEvent {
  const candidate = event as Partial<LineMessageEvent>;
  return (
    event.type === "message" &&
    typeof candidate.message?.id === "string" &&
    typeof candidate.source?.type === "string"
  );
}

/** The chat an event was said in: the user for a one-to-one chat, else the
 *  group or the room. */
export function chatOf(source: LineSource): ChatId {
  if (source.type === "group") return source.groupId as ChatId;
  if (source.type === "room") return source.roomId as ChatId;
  return source.userId as ChatId;
}

/** LINE's kinds of message that carry a file Rome can fetch later. */
const FILE_TYPES: Readonly<Record<string, Attachment["type"]>> = {
  image: "image",
  video: "video",
  audio: "audio",
  file: "document",
};

function attachmentsOf(message: LineMessageEvent["message"]): Attachment[] {
  const fileType = FILE_TYPES[message.type];
  // The url is LINE's message id; the file is fetched by it on demand.
  if (fileType) {
    return [
      {
        type: fileType,
        url: message.id,
        ...(message.fileName ? { fileName: message.fileName } : {}),
      },
    ];
  }
  if (message.type === "sticker") return [{ type: "sticker" }];
  if (message.type === "location") {
    const caption = [message.title, message.address].filter(Boolean).join(", ");
    return [{ type: "location", ...(caption ? { caption } : {}) }];
  }
  return [];
}

/**
 * The message a message event carries, as LINE reported it. `botUserId` is
 * the account's own id, which a mention of the bot names. `senderName` is the
 * name LINE shows for the sender, when Rome looked it up.
 */
export function messageOf(
  event: LineMessageEvent,
  botUserId: string,
  senderName?: string,
): Message {
  const { message, source } = event;
  const mentions = message.mention?.mentionees
    ?.filter((mentionee) => mentionee.type === "user")
    .map((mentionee) => (mentionee.isSelf ? botUserId : mentionee.userId))
    .filter((id): id is string => typeof id === "string");
  return {
    id: message.id,
    where: { chatId: chatOf(source), kind: source.type === "user" ? "direct" : "group" },
    // LINE leaves out a group member who has not agreed to share their id.
    sender: {
      accountId: source.userId ?? "",
      ...(senderName ? { name: senderName } : {}),
    },
    content: {
      text: message.type === "text" ? (message.text ?? "") : "",
      attachments: attachmentsOf(message),
    },
    receivedBy: botUserId,
    ...(mentions ? { mentions } : {}),
    ...(message.quotedMessageId ? { replyTo: { messageId: message.quotedMessageId } } : {}),
    saidAt: new Date(event.timestamp),
    raw: event,
  };
}
