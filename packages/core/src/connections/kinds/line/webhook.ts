// What LINE posts to the webhook, read into Connections' messages.
// Reference: https://developers.line.biz/en/reference/messaging-api/#webhook-event-objects

import { createHmac, timingSafeEqual } from "node:crypto";
import type { Attachment, ChatId } from "@rome-os/app-runtime";
import type { Message } from "../../message.js";

export const LINE_KIND = "line";

/** Where LINE posts an account's events: this path under the relay mailbox's
 *  public address, which the drain hands to the LINE connections. */
export const LINE_WEBHOOK_PATH = "/line";

/** The header LINE signs each webhook call in. */
export const LINE_SIGNATURE_HEADER = "x-line-signature";

/** A call's path under the mailbox, `/h/<mailbox>`, is whatever follows it. */
const MAILBOX_ADDRESS = /^\/h\/[^/]+(\/.*)?$/;

/** Whether a drained call is one LINE made to the address a LINE connection
 *  set. A LINE call to any other address is left to the app that takes the
 *  mailbox's other calls. */
export function isLineFrame(frame: { headers: Record<string, string>; path: string }): boolean {
  const path = (frame.path.split("?")[0] ?? "").replace(/\/+$/, "");
  const signed = Object.keys(frame.headers).some(
    (name) => name.toLowerCase() === LINE_SIGNATURE_HEADER,
  );
  return MAILBOX_ADDRESS.exec(path)?.[1] === LINE_WEBHOOK_PATH && signed;
}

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
  /** Where the mention sits in the text, in UTF-16 code units. */
  index: number;
  length: number;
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
    /** Where an image, video or audio file is: at LINE, or at a URL the
     *  sender's app gave. */
    contentProvider?: { type: "line" | "external"; originalContentUrl?: string };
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
  // The url is LINE's message id, by which the file is fetched on demand, or
  // the file's own address when LINE does not hold it.
  if (fileType) {
    const external =
      message.contentProvider?.type === "external"
        ? message.contentProvider.originalContentUrl
        : undefined;
    return [
      {
        type: fileType,
        url: external ?? message.id,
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

/** The text a text message reports: as the sender wrote it, or the bare
 *  command when the text is only mentions and a command. */
function textOf(message: LineMessageEvent["message"]): string {
  if (message.type !== "text") return "";
  const text = message.text ?? "";
  const spans = [...(message.mention?.mentionees ?? [])].sort((a, b) => b.index - a.index);
  if (spans.length === 0) return text;
  let rest = text;
  for (const span of spans) rest = rest.slice(0, span.index) + rest.slice(span.index + span.length);
  const command = rest.trim();
  return command.startsWith("/") && !/\s/.test(command) ? command : text;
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
  // LINE marks every mention in a text, so a text with none mentions nobody.
  const mentions =
    message.type === "text"
      ? (message.mention?.mentionees ?? [])
          .filter((mentionee) => mentionee.type === "user")
          .map((mentionee) => (mentionee.isSelf ? botUserId : mentionee.userId))
          .filter((id): id is string => typeof id === "string")
      : undefined;
  return {
    id: message.id,
    where: { chatId: chatOf(source), kind: source.type === "user" ? "direct" : "group" },
    // LINE leaves out a group member who has not agreed to share their id.
    sender: {
      accountId: source.userId ?? "",
      ...(senderName ? { name: senderName } : {}),
    },
    content: {
      text: textOf(message),
      attachments: attachmentsOf(message),
    },
    receivedBy: botUserId,
    ...(mentions ? { mentions } : {}),
    ...(message.quotedMessageId ? { replyTo: { messageId: message.quotedMessageId } } : {}),
    saidAt: new Date(event.timestamp),
    raw: event,
  };
}
