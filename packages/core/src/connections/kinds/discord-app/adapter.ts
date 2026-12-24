// Transport for Rome's own Discord bot. Channel contract:
// docs/architecture/channels.md.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { ChatId, MessageReceipt, OutgoingMessage } from "@rome-os/app-runtime";
import { Cause, Effect } from "effect";
import { createLogger } from "../../../logger.js";
import type { Message } from "../../messaging/message.js";
import { refuseAttachments, replyToShaped, textToSend } from "../../outbound/send-refusals.js";
import type { HistoryRange } from "../../messaging/adapter.js";
import type { MailboxRead } from "../../types.js";
import { discordAttachment } from "../discord/discord-attachment.js";
import { type DiscordGet, readDiscordHistory } from "../discord/discord-history.js";
import { botReadsHistory } from "../discord/discord-permissions.js";
import { discordAvatarUrl, discordInboundText, splitMessage } from "../discord/discord.js";
import { DiscordAppRefused } from "./errors.js";
import { runDiscordApp } from "./run.js";
import type { DiscordAppCloud } from "./worker.js";

const log = createLogger("discord-app");

/** The headers the Worker stamps on a deposit. */
export const DISCORD_DEPOSIT_HEADER = "x-rome-discord";
export const DISCORD_SIGNATURE_HEADER = "x-rome-discord-signature";

/** Whether a drained frame is one the Discord gateway Worker deposited. */
export function isDiscordFrame(headers: Record<string, string>): boolean {
  return Object.entries(headers).some(
    ([name, value]) => name.toLowerCase() === DISCORD_DEPOSIT_HEADER && value === "1",
  );
}

/** The space of all the bot's direct messages. Every other space is a server, by
 *  its Discord id. */
export const DIRECT_MESSAGES_SPACE = "direct";

const SNOWFLAKE = /^\d{1,20}$/;

/** One message as the Worker deposits it (rome-cloud docs/discord-gateway.md). */
export interface DiscordAppDeposit {
  id: string;
  channelId: string;
  serverId?: string;
  /** The server binding's id, which Rome Cloud gives each binding anew. */
  installationId?: string;
  parentId?: string;
  serverName: string;
  channelName: string;
  /** `avatar` is the sender's avatar hash, null for none. A Worker before it
   *  sends none. */
  sender: { id: string; username?: string; globalName?: string | null; avatar?: string | null };
  content: string;
  referencedMessageId?: string;
  attachments?: Array<{ url: string; filename?: string; contentType?: string; size?: number }>;
  ts: string;
}

/** Whether `signature` is the Worker's: hex HMAC-SHA256 of the exact body,
 *  keyed with the deposit key's text. */
export function isSignedBy(body: Uint8Array, signature: string, depositKey: string): boolean {
  const expected = Buffer.from(createHmac("sha256", depositKey).update(body).digest("hex"));
  const received = Buffer.from(signature.trim().toLowerCase());
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/** A Discord account a person of this Rome connected through Rome Cloud, as
 *  the Worker deposits it: the person, as this Rome named them when it asked
 *  for the link, and the account Discord read. */
export interface DiscordAppAccountLink {
  personId: string;
  userId: string;
  username: string;
  globalName: string | null;
  /** The account's avatar on Discord's CDN, Discord's default one included. */
  avatarUrl: string;
}

/** The account link in a deposit's body, or null when the body is no account
 *  link. An account link has `kind`, which no message has. */
function accountLinkOf(value: unknown): DiscordAppAccountLink | null | "invalid" {
  const raw = value as {
    kind?: unknown;
    personId?: unknown;
    account?: { id?: unknown; username?: unknown; globalName?: unknown; avatar?: unknown };
  } | null;
  if (raw?.kind === undefined) return null;
  if (
    raw.kind !== "account" ||
    typeof raw.personId !== "string" ||
    !raw.personId ||
    typeof raw.account?.id !== "string" ||
    !SNOWFLAKE.test(raw.account.id)
  )
    return "invalid";
  return {
    personId: raw.personId,
    userId: raw.account.id,
    username: typeof raw.account.username === "string" ? raw.account.username : "",
    globalName:
      typeof raw.account.globalName === "string" && raw.account.globalName
        ? raw.account.globalName
        : null,
    avatarUrl: discordAvatarUrl(raw.account.id, raw.account.avatar),
  };
}

function isDeposit(value: unknown): value is DiscordAppDeposit {
  const deposit = value as Partial<DiscordAppDeposit> | null;
  return (
    typeof deposit?.id === "string" &&
    SNOWFLAKE.test(deposit.id) &&
    typeof deposit.channelId === "string" &&
    SNOWFLAKE.test(deposit.channelId) &&
    typeof deposit.sender?.id === "string" &&
    SNOWFLAKE.test(deposit.sender.id) &&
    typeof deposit.content === "string"
  );
}

/**
 * The connection's `Message` for `deposit`, heard by the bot `botId`. Platform
 * facts only. The Worker forwards a message in a server only when it mentions
 * the bot, so a server message names the bot's account among its mentions.
 */
export function messageOf(deposit: DiscordAppDeposit, botId: string, botName: string): Message {
  const direct = deposit.serverId === undefined;
  const saidAt = new Date(deposit.ts);
  // A message written in a server's chat comes from someone of that server, and a
  // direct message belongs to no server. The Worker forwards no message from a bot
  // or a webhook; the bot's own account is the one bot this side can still name.
  const installation =
    !direct &&
    deposit.sender.id !== botId &&
    typeof deposit.installationId === "string" &&
    deposit.installationId
      ? deposit.installationId
      : undefined;
  return {
    id: deposit.id,
    where: {
      chatId: deposit.channelId as ChatId,
      kind: direct ? "direct" : "group",
      space: deposit.serverId ?? DIRECT_MESSAGES_SPACE,
      ...(!direct && deposit.channelName ? { name: deposit.channelName } : {}),
      // A Discord thread is a chat of its own, opened under a channel.
      ...(deposit.parentId ? { thread: { parentChatId: deposit.parentId as ChatId } } : {}),
    },
    sender: {
      accountId: deposit.sender.id,
      ...(deposit.sender.globalName || deposit.sender.username
        ? { name: deposit.sender.globalName || deposit.sender.username }
        : {}),
      ...(deposit.sender.username ? { handle: deposit.sender.username } : {}),
      ...(deposit.sender.avatar !== undefined
        ? { avatarUrl: discordAvatarUrl(deposit.sender.id, deposit.sender.avatar) }
        : {}),
      ...(installation ? { installation } : {}),
    },
    content: {
      text: discordInboundText(deposit.content, (id) => (id === botId ? botName : undefined)),
      attachments: (deposit.attachments ?? []).map((attachment) =>
        discordAttachment({
          url: attachment.url,
          name: attachment.filename ?? null,
          contentType: attachment.contentType ?? null,
        }),
      ),
    },
    receivedBy: botId,
    mentions: direct ? [] : [botId],
    ...(deposit.referencedMessageId ? { replyTo: { messageId: deposit.referencedMessageId } } : {}),
    saidAt: Number.isNaN(saidAt.getTime()) ? new Date() : saidAt,
    raw: deposit,
  };
}

export interface DiscordAppAdapterConfig {
  botId: string;
  botUsername: string;
  depositKey: string;
  cloud: DiscordAppCloud;
  /** Hands on an account link the Worker deposited, and answers the words to
   *  send that account in a direct message, or null for none. The adapter
   *  never decides whose the account is. */
  accountLinked?: (link: DiscordAppAccountLink) => Promise<string | null>;
}

export class DiscordAppAdapter {
  constructor(private readonly config: DiscordAppAdapterConfig) {}

  /**
   * What one mailbox request holds: a message, or an account link to hand on.
   * `not_mine` for a request the Worker did not sign for this instance, and
   * `rejected` for one that is neither.
   */
  read(body: Uint8Array, signature: string): MailboxRead {
    if (!signature || !isSignedBy(body, signature, this.config.depositKey)) {
      log.warn("discord frame not signed for this Rome");
      return "not_mine";
    }
    let deposit: unknown;
    try {
      const raw = JSON.parse(new TextDecoder().decode(body));
      const link = accountLinkOf(raw);
      if (link === "invalid") return "rejected";
      if (link) return { messages: [], events: [this.accountLinked(link)] };
      // Worker v2 uses sender so a v1 instance refuses it instead of linking everyone as guardian.
      // Reading a v1 deposit here is safe: this adapter never says whose an account is.
      deposit = raw && typeof raw === "object" ? { ...raw, sender: raw.sender ?? raw.author } : raw;
    } catch {
      return "rejected";
    }
    if (!isDeposit(deposit)) return "rejected";
    return { messages: [messageOf(deposit, this.config.botId, this.config.botUsername)] };
  }

  /**
   * Hands an account link on and sends the account the answer in a direct
   * message. Never fails: the link is answered 200 either way, and a direct
   * message Discord refuses is only logged.
   */
  private accountLinked(link: DiscordAppAccountLink): Effect.Effect<void> {
    const { accountLinked: handle, cloud } = this.config;
    if (!handle) {
      return Effect.sync(() => log.warn("discord account link dropped: nothing takes it"));
    }
    return Effect.gen(function* () {
      const answer = yield* Effect.promise(() => handle(link));
      if (!answer) return;
      const channelId = yield* cloud.openDirect(link.userId);
      yield* cloud.send({ channelId, content: answer });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          const error = Cause.squash(cause);
          log.warn("discord account link: could not finish", {
            error: error instanceof Error ? error.message : String(error),
          });
        }),
      ),
    );
  }

  /** `chatId`'s history as Discord keeps it, read live as the bot through
   *  the Worker's proxy (discord-history.ts), so it holds the messages that
   *  never mentioned the bot and so never reached Rome. */
  readHistory(chatId: ChatId, read: HistoryRange) {
    const { botId, cloud } = this.config;
    return Effect.tryPromise({
      try: (signal) => {
        const get: DiscordGet = (route, query) => runDiscordApp(cloud.get(route, query), signal);
        return readDiscordHistory(
          {
            get,
            botId,
            textOf: discordInboundText,
            // Discord answers a bot without Read Message History an empty
            // history, so the read asks first. A refusal answers no; a failure
            // that says nothing about access answers null, and a refused token
            // ends the read.
            readsHistoryIn: async (chat) => {
              try {
                return await botReadsHistory(get, chat, botId);
              } catch (error) {
                const status = (error as { status?: unknown } | null)?.status;
                if (status === 401) throw error;
                if (status === 403 || status === 404) return false;
                return null;
              }
            },
          },
          chatId,
          read,
        );
      },
      catch: (error) => error as Error,
    });
  }

  /** Shows the bot typing in `chatId`. Discord drops it after about ten
   *  seconds, or when the bot posts. */
  showTyping(chatId: ChatId) {
    return this.config.cloud.typing(chatId);
  }

  /** Reacts to message `messageId` in `chatId` with `emoji`, as the bot. */
  react(chatId: ChatId, messageId: string, emoji: string) {
    if (!SNOWFLAKE.test(messageId)) {
      return Effect.fail(
        new DiscordAppRefused({
          code: "invalid_id",
          message: `Discord cannot react to message "${messageId}": it is not a Discord message id`,
          status: 0,
        }),
      );
    }
    return this.config.cloud.react({ channelId: chatId, messageId, emoji });
  }

  /** Takes the bot's own reaction `emoji` off message `messageId` in `chatId`. */
  unreact(chatId: ChatId, messageId: string, emoji: string) {
    if (!SNOWFLAKE.test(messageId)) return Effect.void;
    return this.config.cloud.unreact({ channelId: chatId, messageId, emoji });
  }

  /** Posts `message` as the bot, in parts of at most 2000 characters; the
   *  first part replies to the message it answers. */
  send = Effect.fn("DiscordAppAdapter.send")(function* (
    this: DiscordAppAdapter,
    chatId: ChatId,
    message: OutgoingMessage,
  ) {
    refuseAttachments("Discord", message);
    const text = textToSend("Discord", message).trim();
    const replyTo = replyToShaped("Discord", message.replyToMessageId, SNOWFLAKE);
    let first: string | undefined;
    for (const chunk of splitMessage(text)) {
      const sent = yield* this.config.cloud.send({
        channelId: chatId,
        content: chunk,
        ...(first === undefined && replyTo ? { replyTo } : {}),
      });
      first ??= sent.id;
    }
    const receipt: MessageReceipt = { chatId, ...(first ? { messageId: first } : {}) };
    return receipt;
  });
}
