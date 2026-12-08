// One LINE Official Account's bot: it takes the webhook calls LINE makes and
// sends as the account. An answer goes out as a reply while the message it
// answers left a reply token that is still good, which costs nothing, and
// otherwise as a push, which counts against the account's monthly allowance.

import { randomUUID } from "node:crypto";
import type {
  Attachment,
  ChannelMessage,
  ChatId,
  MessageReceipt,
  OutgoingMessage,
} from "@rome-os/app-runtime";
import { createLogger } from "../../../logger.js";
import {
  type IncomingAttachmentPayload,
  isAttachmentTooLargeError,
  readAttachmentResponseBody,
  saveIncomingAttachmentPayloads,
} from "../../inbound/attachment-files.js";
import type { Message } from "../../message.js";
import { refuseAttachments, textToSend } from "../../outbound/send-refusals.js";
import { type LineApi, LineApiError, type LineOutgoing, type LineSent } from "./api.js";
import { isMessageEvent, messageOf, parseWebhookBody, signedByLine } from "./webhook.js";

const log = createLogger("line");

/** LINE holds a reply token for about a minute; Rome stops using one sooner. */
export const REPLY_TOKEN_MS = 50_000;
/** The most characters one text message holds. */
export const TEXT_LIMIT = 5000;
/** The most messages one reply or push carries. */
const MESSAGES_PER_CALL = 5;
/** How many messages' quote tokens are kept, newest last. */
const QUOTE_TOKENS_KEPT = 500;

export interface LineAdapterConfig {
  api: LineApi;
  channelSecret: string;
  /** The account's own user id: the webhook's `destination`. */
  botUserId: string;
  now?: () => number;
}

/** `text` cut into pieces of at most `limit` characters, at a line break
 *  where one falls in the second half of a piece. */
export function splitText(text: string, limit = TEXT_LIMIT): string[] {
  const pieces: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const cut = rest.lastIndexOf("\n", limit);
    const at = cut > limit / 2 ? cut : limit;
    pieces.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

export class LineAdapter {
  private readonly replyTokens = new Map<ChatId, { token: string; at: number }>();
  private readonly quoteTokens = new Map<string, string>();
  private readonly now: () => number;

  constructor(private readonly config: LineAdapterConfig) {
    this.now = config.now ?? Date.now;
  }

  /** Takes one webhook call: checks LINE signed it, then delivers its
   *  messages in the order LINE gave them. Answers the HTTP status for it. */
  async ingest(
    body: Uint8Array,
    signature: string,
    deliver: (message: Message) => void | Promise<void>,
  ): Promise<{ status: number }> {
    if (!signedByLine(this.config.channelSecret, body, signature)) return { status: 401 };
    const call = parseWebhookBody(body);
    if (!call) return { status: 400 };
    if (call.destination !== this.config.botUserId) return { status: 401 };
    for (const event of call.events) {
      if (!isMessageEvent(event)) continue;
      const chatId = messageOf(event, this.config.botUserId).where.chatId;
      if (event.replyToken)
        this.replyTokens.set(chatId, { token: event.replyToken, at: this.now() });
      if (event.message.quoteToken) this.keepQuoteToken(event.message.id, event.message.quoteToken);
      const senderName = event.source.userId
        ? await this.nameOf(chatId, event.source.userId)
        : undefined;
      await deliver(messageOf(event, this.config.botUserId, senderName));
    }
    return { status: 200 };
  }

  async send(chatId: ChatId, message: OutgoingMessage): Promise<MessageReceipt> {
    refuseAttachments("LINE", message);
    const pieces = splitText(textToSend("LINE", message));
    const quoteToken = message.replyToMessageId
      ? this.quoteTokens.get(message.replyToMessageId)
      : undefined;
    const outgoing: LineOutgoing[] = pieces.map((text, index) => ({
      type: "text",
      text,
      ...(index === 0 && quoteToken ? { quoteToken } : {}),
    }));

    let firstId: string | undefined;
    for (let start = 0; start < outgoing.length; start += MESSAGES_PER_CALL) {
      const sent = await this.sendBatch(chatId, outgoing.slice(start, start + MESSAGES_PER_CALL));
      firstId ??= sent.sentMessages?.[0]?.id;
    }
    return { chatId, ...(firstId ? { messageId: firstId } : {}) };
  }

  /** LINE shows its loading animation in one-to-one chats only, whose ids
   *  are user ids. */
  async showTyping(chatId: ChatId): Promise<void> {
    if (!chatId.startsWith("U")) return;
    await this.config.api.showLoading(chatId);
  }

  /** Fetches a message's files from LINE into the profile. Each attachment's
   *  `url` is LINE's id for the message that carried it. */
  async saveIncomingAttachments(message: ChannelMessage): Promise<Attachment[]> {
    const payloads: IncomingAttachmentPayload[] = [];
    for (const attachment of message.attachments) {
      // A file LINE does not hold keeps its own address and is not fetched:
      // the address is the sender's app's, not LINE's.
      if (!attachment.url || /^https?:\/\//.test(attachment.url)) continue;
      const response = await this.config.api.content(attachment.url);
      try {
        payloads.push({
          attachment,
          data: await readAttachmentResponseBody(response),
          mimeType: response.headers.get("content-type") ?? attachment.mimeType,
          ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
        });
      } catch (error) {
        if (!isAttachmentTooLargeError(error)) throw error;
        log.warn("line attachment too large, skipping save", { messageId: message.messageId });
      }
    }
    return saveIncomingAttachmentPayloads({ ...message, channel: "line" }, payloads);
  }

  /** The first call answering a chat spends its reply token while it is still
   *  good; every other call is a push. */
  private async sendBatch(chatId: ChatId, messages: LineOutgoing[]): Promise<LineSent> {
    const held = this.replyTokens.get(chatId);
    this.replyTokens.delete(chatId);
    if (held && this.now() - held.at < REPLY_TOKEN_MS) {
      try {
        return await this.config.api.reply(held.token, messages);
      } catch (error) {
        // LINE refuses a token that lapsed or was spent: push instead.
        if (!(error instanceof LineApiError) || error.status !== 400) throw error;
        log.info("line reply token refused, pushing instead", { chatId });
      }
    }
    return this.config.api.push(chatId, messages, randomUUID());
  }

  private async nameOf(chatId: ChatId, userId: string): Promise<string | undefined> {
    try {
      return await this.config.api.displayName(chatId, userId);
    } catch (error) {
      // A user who has not added the bot as a friend may hide their profile.
      log.info("line sender name unavailable", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private keepQuoteToken(messageId: string, quoteToken: string): void {
    this.quoteTokens.set(messageId, quoteToken);
    if (this.quoteTokens.size > QUOTE_TOKENS_KEPT) {
      const oldest = this.quoteTokens.keys().next().value;
      if (oldest !== undefined) this.quoteTokens.delete(oldest);
    }
  }
}
