// One LINE Official Account's bot: it takes the webhook calls LINE makes and
// sends as the account. An answer goes out as a reply while the message it
// answers left a reply token that is still good, which costs nothing, and
// otherwise as a push, which counts against the account's monthly allowance.

import { randomUUID } from "node:crypto";
import {
  type Attachment,
  type ChannelMessage,
  type ChatId,
  type MessageReceipt,
  type OutgoingMessage,
  SendRefused,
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
import {
  isMessageEvent,
  type LineWebhookBody,
  messageOf,
  parseWebhookBody,
  signedByLine,
} from "./webhook.js";

const log = createLogger("line");

/** LINE holds a reply token for about a minute; Rome stops using one sooner. */
export const REPLY_TOKEN_MS = 50_000;
/** The most characters one text message holds. */
export const TEXT_LIMIT = 5000;
/** The most messages one reply or push carries. */
const MESSAGES_PER_CALL = 5;
/** How many messages' quote tokens are kept, newest last. */
const QUOTE_TOKENS_KEPT = 500;
/** How many delivered messages are remembered, so a call LINE or the relay
 *  sends again delivers none of them twice. */
const DELIVERED_KEPT = 5000;
/** How many senders' names are kept, so a busy chat asks LINE once each. */
const NAMES_KEPT = 500;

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
    let at = cut > limit / 2 ? cut : limit;
    // Never between the two halves of a character such as an emoji.
    const code = rest.charCodeAt(at - 1);
    if (code >= 0xd800 && code <= 0xdbff) at -= 1;
    pieces.push(rest.slice(0, at).trimEnd());
    rest = rest.slice(at).trimStart();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

export class LineAdapter {
  /** Each chat's reply tokens that may still be good, oldest first, stamped
   *  with when LINE sent the message that left them. */
  private readonly replyTokens = new Map<ChatId, { token: string; at: number }[]>();
  private readonly quoteTokens = new Map<string, string>();
  private readonly delivered = new Set<string>();
  private readonly names = new Map<string, string>();
  private ingesting: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly config: LineAdapterConfig) {
    this.now = config.now ?? Date.now;
  }

  /** Takes one webhook call: checks LINE signed it, then delivers its
   *  messages in the order LINE gave them, each once. Calls are taken one at
   *  a time, so a call sent again while the first is still delivering waits
   *  for it. Answers 500 when a message failed to deliver, and holds back the
   *  rest of that chat's messages, so the call comes again and delivers what
   *  is still missing in order. Later calls cannot overtake it: the relay
   *  sends nothing after a call until that call succeeds or is dropped. */
  async ingest(
    body: Uint8Array,
    signature: string,
    deliver: (message: Message) => void | Promise<void>,
  ): Promise<{ status: number }> {
    if (!signedByLine(this.config.channelSecret, body, signature)) return { status: 401 };
    const call = parseWebhookBody(body);
    if (!call) return { status: 400 };
    if (call.destination !== this.config.botUserId) return { status: 401 };
    const turn = this.ingesting.then(() => this.deliverAll(call.events, deliver));
    this.ingesting = turn.catch(() => undefined);
    return turn;
  }

  private async deliverAll(
    events: LineWebhookBody["events"],
    deliver: (message: Message) => void | Promise<void>,
  ): Promise<{ status: number }> {
    this.dropLapsedReplyTokens();
    const heldBack = new Set<ChatId>();
    for (const event of events) {
      if (!isMessageEvent(event) || this.delivered.has(event.message.id)) continue;
      const chatId = messageOf(event, this.config.botUserId).where.chatId;
      if (heldBack.has(chatId)) continue;
      // An answer sent while the message is being delivered can spend these.
      if (event.replyToken) this.keepReplyToken(chatId, event.replyToken, event.timestamp);
      if (event.message.quoteToken) this.keepQuoteToken(event.message.id, event.message.quoteToken);
      const senderName = event.source.userId
        ? await this.nameOf(chatId, event.source.userId)
        : undefined;
      try {
        await deliver(messageOf(event, this.config.botUserId, senderName));
      } catch (error) {
        log.warn("line message not delivered", {
          messageId: event.message.id,
          error: error instanceof Error ? error.message : String(error),
        });
        heldBack.add(chatId);
        continue;
      }
      this.remember(this.delivered, event.message.id, DELIVERED_KEPT);
    }
    return { status: heldBack.size > 0 ? 500 : 200 };
  }

  async send(chatId: ChatId, message: OutgoingMessage): Promise<MessageReceipt> {
    refuseAttachments("LINE", message);
    const pieces = splitText(textToSend("LINE", message));
    const replyTo = message.replyToMessageId;
    const quoteToken = replyTo ? this.quoteTokens.get(replyTo) : undefined;
    if (replyTo && !quoteToken) {
      throw new SendRefused(
        "reply_unaddressable",
        `LINE cannot quote message "${replyTo}": Rome no longer holds its quote token`,
      );
    }
    const outgoing: LineOutgoing[] = pieces.map((text, index) => ({
      type: "text",
      text,
      ...(index === 0 && quoteToken ? { quoteToken } : {}),
    }));

    let firstId: string | undefined;
    for (let start = 0; start < outgoing.length; start += MESSAGES_PER_CALL) {
      const sent = await this.sendBatch(chatId, outgoing.slice(start, start + MESSAGES_PER_CALL));
      firstId ??= sent.sentMessages?.[0]?.id;
      // A message Rome sent can be quoted later too.
      for (const own of sent.sentMessages ?? []) {
        if (own.quoteToken) this.keepQuoteToken(own.id, own.quoteToken);
      }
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

  /** A call spends the chat's oldest reply token that is still good, so a
   *  burst of messages pays for no answer while any token lasts; a call with
   *  none left is a push. */
  private async sendBatch(chatId: ChatId, messages: LineOutgoing[]): Promise<LineSent> {
    const good = (this.replyTokens.get(chatId) ?? []).filter(
      (held) => this.now() - held.at < REPLY_TOKEN_MS,
    );
    const held = good.shift();
    if (good.length > 0) this.replyTokens.set(chatId, good);
    else this.replyTokens.delete(chatId);
    if (held) {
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
    const key = `${chatId}:${userId}`;
    const known = this.names.get(key);
    if (known !== undefined) return known;
    try {
      const name = await this.config.api.displayName(chatId, userId);
      if (name !== undefined) {
        this.names.set(key, name);
        this.remember(this.names, key, NAMES_KEPT);
      }
      return name;
    } catch (error) {
      // A user who has not added the bot as a friend may hide their profile.
      log.info("line sender name unavailable", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private keepReplyToken(chatId: ChatId, token: string, sentAt: number): void {
    const held = (this.replyTokens.get(chatId) ?? []).filter(
      (entry) => this.now() - entry.at < REPLY_TOKEN_MS,
    );
    // A call sent again carries the same token; keep it once.
    if (!held.some((entry) => entry.token === token)) held.push({ token, at: sentAt });
    this.replyTokens.set(chatId, held);
  }

  /** Forgets every chat whose reply tokens have all lapsed, so chats that were
   *  never answered are not kept for good. */
  private dropLapsedReplyTokens(): void {
    for (const [chatId, held] of this.replyTokens) {
      if (held.every((entry) => this.now() - entry.at >= REPLY_TOKEN_MS))
        this.replyTokens.delete(chatId);
    }
  }

  private keepQuoteToken(messageId: string, quoteToken: string): void {
    this.quoteTokens.set(messageId, quoteToken);
    this.remember(this.quoteTokens, messageId, QUOTE_TOKENS_KEPT);
  }

  /** Adds `key` to a store kept to `kept` entries, dropping the oldest. */
  private remember(store: Set<string> | Map<string, unknown>, key: string, kept: number): void {
    if (store instanceof Set) store.add(key);
    if (store.size > kept) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
  }
}
