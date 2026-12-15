// Transport for Rome's own Discord bot. Channel contract:
// docs/architecture/channels.md.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { ChannelMessage, ChatId, MessageReceipt, OutgoingMessage } from "@rome-os/app-runtime";
import { createLogger } from "../../../logger.js";
import type { Message } from "../../message.js";
import { refuseAttachments, replyToShaped, textToSend } from "../../outbound/send-refusals.js";
import type { TalkHistoryRead } from "../../types.js";
import { discordAttachment } from "../discord/discord-attachment.js";
import { type DiscordGet, readDiscordHistory } from "../discord/discord-history.js";
import { botReadsHistory } from "../discord/discord-permissions.js";
import { discordInboundText, splitMessage } from "../discord/discord.js";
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

const SNOWFLAKE = /^\d{1,20}$/;

/** One message as the Worker deposits it (rome-cloud docs/discord-gateway.md). */
export interface DiscordAppDeposit {
  id: string;
  channelId: string;
  serverId?: string;
  parentId?: string;
  serverName: string;
  channelName: string;
  sender: { id: string; username?: string; globalName?: string | null };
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

/** An account's avatar on Discord's CDN, from its avatar hash. Without a
 *  hash, or with anything that is not one, it is the default avatar Discord
 *  itself shows for the account, so nothing else ends up in the URL. */
function avatarUrl(userId: string, hash: unknown): string {
  if (typeof hash === "string" && /^(a_)?[0-9a-f]{32}$/.test(hash)) {
    return `https://cdn.discordapp.com/avatars/${userId}/${hash}.png?size=64`;
  }
  return `https://cdn.discordapp.com/embed/avatars/${(BigInt(userId) >> 22n) % 6n}.png`;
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
    avatarUrl: avatarUrl(raw.account.id, raw.account.avatar),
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
  return {
    id: deposit.id,
    where: {
      chatId: deposit.channelId as ChatId,
      kind: direct ? "direct" : "group",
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

/** What a frame came to, as the drain reads an HTTP status. */
export interface IngestResult {
  status: number;
}

export class DiscordAppAdapter {
  private deliver?: (message: Message) => void;

  constructor(private readonly config: DiscordAppAdapterConfig) {}

  start(deliver: (message: Message) => void): void {
    this.deliver = deliver;
  }

  stop(): void {
    this.deliver = undefined;
  }

  /**
   * One drained frame: a message, or an account link. 401 for a frame the
   * Worker did not sign for this instance and 400 for one that is neither,
   * both dropped for good. Every
   * other frame answers 200, also when Rome could not take its message (not
   * started): that is logged, and the mailbox is
   * never asked to deliver it again.
   */
  async ingest(body: Uint8Array, signature: string): Promise<IngestResult> {
    if (!signature || !isSignedBy(body, signature, this.config.depositKey)) {
      log.warn("discord frame dropped: not signed for this Rome");
      return { status: 401 };
    }
    let deposit: unknown;
    try {
      const raw = JSON.parse(new TextDecoder().decode(body));
      const link = accountLinkOf(raw);
      if (link === "invalid") return { status: 400 };
      if (link) {
        await this.accountLinked(link);
        return { status: 200 };
      }
      // Worker v2 uses sender so a v1 instance refuses it instead of linking everyone as guardian.
      // Reading a v1 deposit here is safe: this adapter never says whose an account is.
      deposit = raw && typeof raw === "object" ? { ...raw, sender: raw.sender ?? raw.author } : raw;
    } catch {
      return { status: 400 };
    }
    if (!isDeposit(deposit)) return { status: 400 };
    const deliver = this.deliver;
    if (!deliver) {
      log.error("discord message dropped: the connection is not running", { id: deposit.id });
      return { status: 200 };
    }
    try {
      deliver(messageOf(deposit, this.config.botId, this.config.botUsername));
    } catch (error) {
      log.error("discord message dropped: Rome could not take it", {
        id: deposit.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return { status: 200 };
  }

  /**
   * Hands an account link on and sends the account the answer in a direct
   * message. Never throws: the link is answered 200 either way, and a direct
   * message Discord refuses is only logged.
   */
  private async accountLinked(link: DiscordAppAccountLink): Promise<void> {
    const handle = this.config.accountLinked;
    if (!handle) {
      log.warn("discord account link dropped: nothing takes it");
      return;
    }
    try {
      const answer = await handle(link);
      if (!answer) return;
      const channelId = await this.config.cloud.openDirect(link.userId);
      await this.config.cloud.send({ channelId, content: answer });
    } catch (error) {
      log.warn("discord account link: could not finish", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** `chatId`'s history as Discord keeps it, read live as the bot through
   *  the Worker's proxy (discord-history.ts), so it holds the messages that
   *  never mentioned the bot and so never reached Rome. */
  async readHistory(chatId: ChatId, read: TalkHistoryRead): Promise<ChannelMessage[]> {
    const get: DiscordGet = (route, query) => this.config.cloud.get(route, query);
    const { botId } = this.config;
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
  }

  /** Shows the bot typing in `chatId`. Discord drops it after about ten
   *  seconds, or when the bot posts. */
  async showTyping(chatId: ChatId): Promise<void> {
    await this.config.cloud.typing(chatId);
  }

  /** Reacts to message `messageId` in `chatId` with `emoji`, as the bot. */
  async react(chatId: ChatId, messageId: string, emoji: string): Promise<void> {
    if (!SNOWFLAKE.test(messageId)) {
      throw new Error(
        `Discord cannot react to message "${messageId}": it is not a Discord message id`,
      );
    }
    await this.config.cloud.react({ channelId: chatId, messageId, emoji });
  }

  /** Takes the bot's own reaction `emoji` off message `messageId` in `chatId`. */
  async unreact(chatId: ChatId, messageId: string, emoji: string): Promise<void> {
    if (!SNOWFLAKE.test(messageId)) return;
    await this.config.cloud.unreact({ channelId: chatId, messageId, emoji });
  }

  /** Posts `message` as the bot, in parts of at most 2000 characters; the
   *  first part replies to the message it answers. */
  async send(chatId: ChatId, message: OutgoingMessage): Promise<MessageReceipt> {
    refuseAttachments("Discord", message);
    const text = textToSend("Discord", message).trim();
    const replyTo = replyToShaped("Discord", message.replyToMessageId, SNOWFLAKE);
    let first: string | undefined;
    for (const chunk of splitMessage(text)) {
      const sent = await this.config.cloud.send({
        channelId: chatId,
        content: chunk,
        ...(first === undefined && replyTo ? { replyTo } : {}),
      });
      first ??= sent.id;
    }
    return { chatId, ...(first ? { messageId: first } : {}) };
  }
}
