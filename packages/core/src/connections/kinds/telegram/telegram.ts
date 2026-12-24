import { Effect, type Scope } from "effect";
import { Bot, type Context, InputFile } from "grammy";
import type { MessageEntity } from "grammy/types";
import { Marked, Renderer, type Token } from "marked";
import type { ChannelMessage, ChatId, MessageReceipt } from "@rome-os/app-runtime";
import type { Attachment, OutgoingMessage, OutgoingAttachment } from "../../../types.js";
import {
  isAttachmentTooLargeError,
  readAttachmentResponseBody,
  saveIncomingAttachmentPayloads,
} from "../../inbound/attachment-files.js";
import { createLogger } from "../../../logger.js";
import type * as connections from "../../messaging/message.js";
import { promised } from "../../promised.js";
import {
  ALL_ATTACHMENT_TYPES,
  attachmentsToSend,
  numericReplyTo,
  textToSend,
} from "../../outbound/send-refusals.js";
import { basename } from "node:path";
import { splitMarkdown, TELEGRAM_TEXT_LIMIT, tablesAsLists } from "./telegram-text.js";

const log = createLogger("telegram");

/**
 * Convert standard Markdown to Telegram-compatible HTML using `marked`.
 * Telegram supports: <b>, <i>, <u>, <s>, <code>, <pre>, <a>, <blockquote>.
 * Everything else is stripped/flattened to plain text.
 */
const telegramMarked = new Marked();

// Renderer methods that contain inline tokens must call this.parser.parseInline(tokens)
// to recursively render children (bold, italic, links, etc.). Using the raw `text`
// property would bypass inline parsing and output raw markdown.
const telegramRenderer: Partial<Renderer> = {
  // Block-level — these contain inline tokens that need recursive parsing
  heading(this: Renderer, { tokens }: { tokens: Token[] }) {
    return `<b>${this.parser.parseInline(tokens)}</b>\n`;
  },
  paragraph(this: Renderer, { tokens }: { tokens: Token[] }) {
    return `${this.parser.parseInline(tokens)}\n\n`;
  },
  blockquote(this: Renderer, { text }: { text: string }) {
    return `<blockquote>${text.trim()}</blockquote>\n`;
  },
  list(
    this: Renderer,
    { items }: { ordered: boolean; items: { tokens: Token[]; text: string }[] },
  ) {
    return items.map((item) => `- ${this.parser.parse(item.tokens).trim()}`).join("\n") + "\n\n";
  },
  listitem(this: Renderer, { tokens }: { tokens: Token[] }) {
    return this.parser.parseInline(tokens);
  },
  code({ text, lang }: { text: string; lang?: string }) {
    if (lang) {
      return `<pre><code class="language-${lang}">${escapeHtml(text)}</code></pre>\n`;
    }
    return `<pre>${escapeHtml(text)}</pre>\n`;
  },
  hr() {
    return "\n---\n";
  },

  // Inline — these also contain sub-tokens for nested formatting
  strong(this: Renderer, { tokens }: { tokens: Token[] }) {
    return `<b>${this.parser.parseInline(tokens)}</b>`;
  },
  em(this: Renderer, { tokens }: { tokens: Token[] }) {
    return `<i>${this.parser.parseInline(tokens)}</i>`;
  },
  del(this: Renderer, { tokens }: { tokens: Token[] }) {
    return `<s>${this.parser.parseInline(tokens)}</s>`;
  },
  codespan({ text }: { text: string }) {
    return `<code>${escapeHtml(text)}</code>`;
  },
  link(this: Renderer, { href, tokens }: { href: string; tokens: Token[] }) {
    return `<a href="${href}">${this.parser.parseInline(tokens)}</a>`;
  },
  image({ href, text }: { href: string; text: string }) {
    return `[${text}](${href})`;
  },
  br() {
    return "\n";
  },
};

telegramMarked.use({ renderer: telegramRenderer });

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function markdownToTelegramHtml(md: string): string {
  const raw = telegramMarked.parse(md) as string;
  // marked wraps output in <p> tags and may add trailing whitespace; clean up
  return raw.replace(/<\/?p>/g, "").trim();
}

/** The Markdown as Telegram HTML, or null when it does not convert. */
function telegramHtmlOf(md: string): string | null {
  try {
    return markdownToTelegramHtml(md) || null;
  } catch {
    return null;
  }
}

/** Whether the Markdown goes in one message, as HTML and, should Telegram
 *  refuse that, as the plain text sent instead. */
export function fitsOneMessage(md: string): boolean {
  if (md.length > TELEGRAM_TEXT_LIMIT) return false;
  const html = telegramHtmlOf(md);
  return html === null || html.length <= TELEGRAM_TEXT_LIMIT;
}

/**
 * The transport seam: tests inject a Bot wired to a fake Telegram Bot API
 * server via grammy's transformer API (see `test/kit/fake-telegram.ts`)
 * instead of module-mocking grammy.
 */
export type CreateTelegramBot = (botToken: string) => Bot;

/**
 * The Telegram Bot API transport. Inbound updates arrive as a Connections
 * message whose `raw` is the Bot API message, so the Connection integration
 * delivers them as they are.
 */
export class TelegramAdapter {
  private bot: Bot;

  constructor(
    private config: { botToken: string },
    createBot: CreateTelegramBot = (botToken) => new Bot(botToken),
  ) {
    this.bot = createBot(config.botToken);
  }

  /** Hands each message to `deliver` until the scope closes, or fails with what
   *  ended the long poll. A refused token fails it before any message. */
  run(deliver: (message: connections.Message) => void): Effect.Effect<never, Error, Scope.Scope> {
    return Effect.gen({ self: this }, function* () {
      this.listen(deliver);
      // Waits for grammy to let in-flight updates and the long poll finish.
      yield* Effect.addFinalizer(() => Effect.promise(() => this.bot.stop()));
      // Calls getMe, so a refused token shows before the first poll.
      // The signal ends grammy's own retries. Its type is a polyfill's.
      yield* promised((signal) => this.bot.init(signal as Parameters<Bot["init"]>[0]));
      log.info("bot started");
      // Polls until the bot is stopped, and rejects when it cannot go on.
      yield* promised(() => this.bot.start()).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => log.error("polling error", { error: error.message })),
        ),
      );
      return yield* Effect.never;
    });
  }

  private listen(deliver: (message: connections.Message) => void): void {
    // Telegram sends "message" updates for private/group chats
    // and "channel_post" updates for broadcast channels.
    this.bot.on(["message", "channel_post"], (ctx: Context) => {
      const rawMsg = ctx.message ?? ctx.channelPost;
      if (!rawMsg) return;

      const chat = ctx.chat!;
      const chatTitle = "title" in chat ? (chat as { title?: string }).title : undefined;
      // A channel post, or a message sent on behalf of a chat, speaks as the
      // chat rather than as a person.
      const fromPerson = ctx.from && !ctx.channelPost && !rawMsg.sender_chat ? ctx.from : undefined;
      // The name of whoever the sender id names: the person, the chat the
      // message speaks for, or the channel posting. Absent where Telegram gives
      // none, rather than a placeholder that would read as a name.
      const senderName = fromPerson
        ? [fromPerson.first_name, fromPerson.last_name].filter(Boolean).join(" ")
        : rawMsg.sender_chat
          ? (rawMsg.sender_chat as { title?: string }).title
          : chatTitle;

      const text = rawMsg.text ?? rawMsg.caption ?? "";
      const replied = rawMsg.reply_to_message;
      const msg: connections.Message = {
        id: String(rawMsg.message_id),
        where: {
          chatId: String(chat.id) as ChatId,
          kind: chat.type === "private" ? "direct" : "group",
          ...(chatTitle ? { name: chatTitle } : {}),
        },
        sender: {
          accountId: ctx.channelPost
            ? String(chat.id)
            : rawMsg.sender_chat
              ? String(rawMsg.sender_chat.id)
              : ctx.from
                ? String(ctx.from.id)
                : String(chat.id),
          ...(senderName ? { name: senderName } : {}),
          ...(fromPerson?.username ? { handle: fromPerson.username } : {}),
        },
        content: { text, attachments: this.extractAttachments(ctx) },
        receivedBy: String(ctx.me.id),
        mentions: telegramMentions(rawMsg.entities ?? rawMsg.caption_entities ?? [], text, ctx.me),
        ...(replied
          ? {
              replyTo: {
                messageId: String(replied.message_id),
                ...(replied.from ? { senderAccountId: String(replied.from.id) } : {}),
              },
            }
          : {}),
        saidAt: new Date(rawMsg.date * 1000),
        raw: rawMsg,
      };

      log.info("message received", { from: msg.sender.accountId, chatId: msg.where.chatId });

      deliver(msg);
    });
  }

  send = Effect.fn("TelegramAdapter.send")(
    function* (this: TelegramAdapter, chatId: ChatId, message: OutgoingMessage) {
      const threadId: string = chatId;
      const { text, replyId, attachments } = yield* promised(async () => ({
        text: textToSend("telegram", message),
        replyId: numericReplyTo("telegram", message.replyToMessageId),
        attachments: await attachmentsToSend("telegram", message, {
          types: ALL_ATTACHMENT_TYPES,
          urls: true,
        }),
      }));
      const replyParams =
        replyId === undefined ? {} : { reply_parameters: { message_id: replyId } };

      let messageId: string | undefined;
      if (text) {
        // One message holds 4096 characters, so a longer text goes as several,
        // the first quoting the message it replies to.
        const chunks = splitMarkdown(tablesAsLists(text), fitsOneMessage);
        for (const [index, chunk] of chunks.entries()) {
          const sent = yield* this.sendText(threadId, chunk, index === 0 ? replyParams : {});
          messageId ??= sent;
        }
      }

      // With no text, the first attachment carries the quote.
      for (const [index, attachment] of attachments.entries()) {
        const quote = !text && index === 0 ? replyParams : {};
        yield* promised(() => this.sendAttachment(threadId, attachment, quote));
      }

      log.info("message sent", { threadId });
      return { chatId, ...(messageId ? { messageId } : {}) } satisfies MessageReceipt;
    },
    (sending, chatId) =>
      Effect.tapError(sending, (error) =>
        Effect.sync(() =>
          log.error("failed to send message", { threadId: chatId, error: error.message }),
        ),
      ),
  );

  /** Sends one message's Markdown as Telegram HTML, or as plain text when
   *  that fails, and gives its id. */
  private sendText(
    threadId: string,
    text: string,
    replyParams: { reply_parameters?: { message_id: number } },
  ): Effect.Effect<string, Error> {
    const sendAs = (body: string, options: { parse_mode?: "HTML" }) =>
      promised(() => this.bot.api.sendMessage(threadId, body, { ...options, ...replyParams })).pipe(
        Effect.map((sent) => String(sent.message_id)),
      );

    const html = telegramHtmlOf(text);
    if (html === null) {
      log.warn("markdown→html conversion failed, will send as plain text", {
        threadId,
        input: text.slice(0, 500),
      });
      return sendAs(text, {});
    }
    log.info("markdown→html conversion", {
      input: text.slice(0, 500),
      output: html.slice(0, 500),
    });
    return sendAs(html, { parse_mode: "HTML" }).pipe(
      Effect.catch((error) => {
        log.warn("HTML parse failed, sending as plain text", {
          threadId,
          error: error.message,
          html: html.slice(0, 500),
        });
        return sendAs(text, {});
      }),
    );
  }

  /** Download a message's files into the profile. Each attachment's `url` is
   *  its Bot API `file_id`, so the message needs no provider event. */
  async saveIncomingAttachments(message: ChannelMessage): Promise<Attachment[]> {
    const payloads = [];
    for (const attachment of message.attachments) {
      if (!attachment.url) continue;
      const file = await this.bot.api.getFile(attachment.url);
      if (!file.file_path) continue;
      const response = await fetch(
        `https://api.telegram.org/file/bot${this.config.botToken}/${file.file_path}`,
        { signal: AbortSignal.timeout(30_000) },
      );
      if (!response.ok) {
        throw new Error(`failed to download Telegram attachment: ${response.status}`);
      }
      try {
        payloads.push({
          attachment,
          data: await readAttachmentResponseBody(response),
          mimeType: response.headers.get("content-type") ?? attachment.mimeType,
          fileName: attachment.fileName ?? basename(file.file_path),
        });
      } catch (err) {
        if (!isAttachmentTooLargeError(err)) throw err;
        log.warn("telegram attachment too large, skipping save", {
          messageId: message.messageId,
          bytes: err.bytes,
          fileName: attachment.fileName ?? basename(file.file_path),
        });
      }
    }
    return saveIncomingAttachmentPayloads({ ...message, channel: "telegram" }, payloads);
  }

  private extractAttachments(ctx: Context): Attachment[] {
    const attachments: Attachment[] = [];
    const msg = ctx.message ?? ctx.channelPost;
    if (!msg) return attachments;

    if (msg.photo && msg.photo.length > 0) {
      // Use the largest photo (last in array)
      const largest = msg.photo[msg.photo.length - 1];
      attachments.push({
        type: "image",
        url: largest.file_id,
        caption: msg.caption ?? undefined,
      });
    }

    if (msg.document) {
      attachments.push({
        type: "document",
        url: msg.document.file_id,
        mimeType: msg.document.mime_type ?? undefined,
        fileName: msg.document.file_name ?? undefined,
        caption: msg.caption ?? undefined,
      });
    }

    if (msg.video) {
      attachments.push({
        type: "video",
        url: msg.video.file_id,
        mimeType: msg.video.mime_type ?? undefined,
        fileName: msg.video.file_name ?? undefined,
        caption: msg.caption ?? undefined,
      });
    }

    if (msg.audio) {
      attachments.push({
        type: "audio",
        url: msg.audio.file_id,
        mimeType: msg.audio.mime_type ?? undefined,
        fileName: msg.audio.file_name ?? undefined,
        caption: msg.caption ?? undefined,
      });
    }

    if (msg.sticker) {
      attachments.push({
        type: "sticker",
        url: msg.sticker.file_id,
      });
    }

    return attachments;
  }

  private async sendAttachment(
    threadId: string,
    att: OutgoingAttachment,
    quote: { reply_parameters?: { message_id: number } } = {},
  ): Promise<void> {
    const source = att.source.startsWith("http") ? att.source : new InputFile(att.source);
    const options = { ...quote, ...(att.caption ? { caption: att.caption } : {}) };

    switch (att.type) {
      case "image":
        await this.bot.api.sendPhoto(threadId, source, options);
        break;
      case "video":
        await this.bot.api.sendVideo(threadId, source, options);
        break;
      case "audio":
        await this.bot.api.sendAudio(threadId, source, options);
        break;
      case "document":
        await this.bot.api.sendDocument(threadId, source, options);
        break;
    }
  }
}

/**
 * The accounts a message's entities mention. A text mention names its user
 * by Telegram user id. An `@handle`, alone or ending a bot command, names the
 * bot's own account by its id when it is the bot's handle. Telegram gives no
 * id for another `@handle`, so that account is listed as its handle, which
 * no user id can equal.
 */
export function telegramMentions(
  entities: readonly MessageEntity[],
  text: string,
  me: { readonly id: number; readonly username: string },
): string[] {
  const handle = `@${me.username.toLowerCase()}`;
  const mentioned = new Set<string>();
  for (const entity of entities) {
    if (entity.type === "text_mention") {
      mentioned.add(String(entity.user.id));
      continue;
    }
    const said = text.slice(entity.offset, entity.offset + entity.length).toLowerCase();
    if (
      (entity.type === "mention" && said === handle) ||
      (entity.type === "bot_command" && said.endsWith(handle))
    ) {
      mentioned.add(String(me.id));
    } else if (entity.type === "mention") {
      mentioned.add(said);
    }
  }
  return [...mentioned];
}
