// What Rome's Slack app says and reads in the chats of one workspace, for the
// connection's talker and for its account's tools alike. Channel contract:
// docs/architecture/channels.md.

import type {
  ChannelMessage,
  ChatId,
  MessageReceipt,
  OutgoingMessage,
  SendRefused,
} from "@rome-os/app-runtime";
import { Cache, Data, Effect, Exit, Fiber, Option } from "effect";
import { createLogger } from "../../../logger.js";
import { directoryPage } from "../../directory-page.js";
import { refuseAttachments, replyToShaped, textToSend } from "../../outbound/send-refusals.js";
import type { TalkHistoryRead } from "../../types.js";
import { parseSlackChatId, replyThreadOf, slackMessageId, splitSlackText } from "../slack/slack.js";
import { SlackMemberChannels } from "./channels.js";
import { cannot, type SlackCallError, SlackCredentialRefused, SlackRefused } from "./errors.js";
import {
  inTimeline,
  isSaid,
  type SlackMember,
  slackMessage,
  type SlackWireMessage,
} from "./message.js";
import { SlackReadGate } from "./read-gate.js";
import { readTimeline } from "./timeline.js";
import { compareTs } from "./timeline-order.js";
import { SlackWorkspace } from "./web-api.js";

const log = createLogger("slack-app");

export const SLACK_MESSAGE_ID = /^\d+\.\d+(?::\d+\.\d+)?$/;

const USER_NAME_CACHE_SIZE = 500;
/** How long Slack's answer about an account is kept. An account made a guest
 *  or deleted reads as it was until then. */
const USER_NAME_TTL_MS = 5 * 60 * 1000;
/** How long a history read waits for its authors' names. */
const NAME_WAIT_MS = 3_000;

/** Slack's allowance for conversations.history: one request a minute in a
 *  workspace, of at most 15 messages. */
const HISTORY_INTERVAL_MS = 60 * 1000;
const HISTORY_PAGE = 15;
/** The longest a read holds its turn waiting for Slack's next request. */
const HISTORY_MAX_WAIT_MS = 60 * 1000;
/** How reads of Slack's history take turns. Slack allows conversations.replies
 *  its own request a minute, apart from conversations.history. */
export interface SlackReadGates {
  history: SlackReadGate;
  replies: SlackReadGate;
}

function slackReadGates(): SlackReadGates {
  const gate = () =>
    new SlackReadGate({ intervalMs: HISTORY_INTERVAL_MS, maxWaitMs: HISTORY_MAX_WAIT_MS });
  return { history: gate(), replies: gate() };
}

/** Slack's refusals that mean the app may not read a conversation. */
const NOT_READABLE = new Set(["channel_not_found", "not_in_channel", "missing_scope"]);

/** What a read of a channel says when the workspace was connected before
 *  Rome's Slack app asked to read channels. */
export const REAPPROVE_FOR_HISTORY =
  "Rome's Slack app may not read channels in this workspace yet: it was connected before the app asked for that. Ask the guardian to approve the app again from Slack in Settings › Connections.";

/** A read's failure as an agent reads it: a chat the app may not read named,
 *  with what would let it. */
function unreadable<E>(error: E, chatId: string) {
  if (!(error instanceof SlackRefused) || !NOT_READABLE.has(error.code)) return error;
  if (error.code === "missing_scope") {
    return cannot(
      `This Slack account may not read chat ${chatId} (missing_scope). ${REAPPROVE_FOR_HISTORY}`,
    );
  }
  if (error.code === "not_in_channel") {
    return cannot(
      `Rome's Slack app is not a member of chat ${chatId}, so it may not read it (not_in_channel). Someone in Slack can add it with /invite.`,
    );
  }
  return cannot(`This Slack account may not read chat ${chatId} (${error.code})`);
}

/** The message's own ts: a reply's id names its thread first. */
function tsOfId(messageId: string | undefined): string {
  return messageId ? messageId.slice(messageId.lastIndexOf(":") + 1) : "";
}

/** Whether a message said at `ts` is within a read's bounds. */
function withinRead(ts: string, read: TalkHistoryRead): boolean {
  const at = Number.parseFloat(ts) * 1_000;
  if (read.since && at < read.since.getTime()) return false;
  if (read.until && at > read.until.getTime()) return false;
  if (read.olderThan && compareTs(ts, read.olderThan) >= 0) return false;
  if (read.newerThan && compareTs(ts, read.newerThan) <= 0) return false;
  return true;
}

/** Slack took the first parts of a long message, and `cause` stopped the rest. */
export class SlackCutShort extends Data.TaggedError("SlackCutShort")<{
  readonly sentParts: number;
  readonly parts: number;
  readonly cause: SlackCallError;
}> {}

export interface SlackChatsConfig {
  /** The connection kind the channel records carry. */
  channel: string;
  teamId: string;
  botUserId: string;
  /** Defaults to gates of its own, at Slack's allowance. */
  gates?: SlackReadGates;
  /** Reads an author whose workspace Slack has not said as one of this
   *  workspace, for a reader that leaves the workspace out. Without it such a
   *  read fails. */
  assumeOwnWorkspace?: boolean;
  /** Slack refused the credential while it was asked who an account is, which
   *  fails no call. */
  refused?: (error: SlackCredentialRefused) => void;
}

/** Reads need a scope that outlives them, which ends the lookups they leave
 *  running. */
export class SlackChats {
  /** Slack's answers about accounts. A second ask for an account Slack has
   *  not answered yet waits on the first. An answer without the member's
   *  workspace is not kept, so a message held for want of it asks again. */
  readonly #names = Effect.runSync(
    Cache.makeWith((userId: string) => this.askSlackForName(userId), {
      capacity: USER_NAME_CACHE_SIZE,
      requireServicesAt: "lookup",
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value.teamId?.startsWith("T") ? USER_NAME_TTL_MS : 0,
    }),
  );
  /** The workspace each author was heard under, so a read names them as
   *  they were heard. */
  private readonly heardWorkspaces = new Map<string, string>();
  /** The channels the app is a member of, by name. */
  private readonly memberChannels = new SlackMemberChannels();

  private readonly gates: SlackReadGates;

  constructor(private readonly config: SlackChatsConfig) {
    this.gates = config.gates ?? slackReadGates();
  }

  /** `chatId`, with a channel's name in it made the channel's id as Slack
   *  names it now. */
  resolveNow(chatId: string) {
    return this.memberChannels.resolve(chatId, { fresh: true });
  }

  /** What Slack says of the account `userId`, best effort. */
  member(userId: string) {
    return Cache.get(this.#names, userId);
  }

  /** Sends `message` to `named`, and answers where its first part landed. */
  send = Effect.fn("SlackChats.send")(function* (
    this: SlackChats,
    named: string,
    message: OutgoingMessage,
  ) {
    const { text, replyTo } = yield* Effect.try({
      try: () => {
        refuseAttachments("slack", message);
        return {
          text: textToSend("slack", message).trim(),
          replyTo: replyToShaped("slack", message.replyToMessageId, SLACK_MESSAGE_ID),
        };
      },
      catch: (error) => error as SendRefused,
    });
    // Only a channel's name waits on Slack, so a send by id posts at once.
    const chatId = yield* this.resolveNow(named);
    const parsed = parseSlackChatId(chatId);
    const threadTs = parsed.threadTs ?? replyThreadOf(parsed.channelId, replyTo);
    const chunks = splitSlackText(text);
    let firstTs: string | undefined;
    for (const [sentParts, markdown] of chunks.entries()) {
      const sent = yield* SlackWorkspace.use((slack) =>
        slack.postMessage({ channel: parsed.channelId, markdown, threadTs }),
      ).pipe(
        Effect.mapError((cause) =>
          sentParts > 0 ? new SlackCutShort({ sentParts, parts: chunks.length, cause }) : cause,
        ),
      );
      firstTs ??= sent.ts;
    }
    const receipt: MessageReceipt = {
      chatId,
      ...(firstTs ? { messageId: slackMessageId(firstTs, threadTs) } : {}),
    };
    return receipt;
  });

  /** `wire` of chat `chatId` as a read answers it. */
  private messageIn(chatId: string, wire: SlackWireMessage, names: Map<string, SlackMember>) {
    return Effect.try({
      try: () => slackMessage(this.context(chatId), wire, this.memberOf(wire.user, names)),
      catch: (error) => cannot((error as Error).message),
    });
  }

  /** What `slackMessage` needs to know of a message's chat. */
  context(chatId: string) {
    return {
      channel: this.config.channel,
      teamId: this.config.teamId,
      botUserId: this.config.botUserId,
      chatId,
    };
  }

  /** One page of a chat's history, taking its turn at the read gate. */
  private historyPage = (channelId: string, bounds: { latest?: string }) =>
    this.gates.history.run(this.fetchPage(channelId, bounds.latest));

  private fetchPage = Effect.fn("SlackChats.fetchPage")(function* (
    this: SlackChats,
    channelId: string,
    latest: string | undefined,
  ) {
    const page = yield* SlackWorkspace.use((slack) =>
      slack.conversationHistory({
        channel: channelId,
        ...(latest ? { latest } : {}),
        limit: HISTORY_PAGE,
      }),
    );
    const wires = page.messages.filter(inTimeline);
    const names = yield* this.namesOf(wires);
    const messages: Array<{ ts: string; message: ChannelMessage }> = [];
    for (const wire of wires) {
      const message = yield* this.messageIn(channelId, wire, names);
      if (message) messages.push({ ts: wire.ts, message });
    }
    return { messages, hasMore: page.hasMore, oldest: page.messages.at(-1)?.ts };
  });

  /**
   * The messages of a chat's timeline within `read`'s bounds, newest first.
   * Replies inside a thread are not in it. Fails naming the chat when the
   * app may not read it.
   */
  read = Effect.fn("SlackChats.read")(function* (
    this: SlackChats,
    chatId: ChatId,
    read: TalkHistoryRead,
  ) {
    const olderThan = yield* boundOf("olderThan", read.olderThan);
    const newerThan = yield* boundOf("newerThan", read.newerThan);
    const within: TalkHistoryRead = {
      ...read,
      ...(olderThan ? { olderThan } : {}),
      ...(newerThan ? { newerThan } : {}),
    };
    const { channelId, threadTs } = parseSlackChatId(yield* this.memberChannels.resolve(chatId));
    return yield* (
      threadTs
        ? this.readThread(channelId, threadTs, within)
        : readTimeline(this.historyPage, channelId as ChatId, within)
    ).pipe(Effect.mapError((error) => unreadable(error, chatId)));
  });

  /**
   * A thread's messages within `read`'s bounds, newest first, its root
   * included. Slack answers a thread oldest first, one page of 15 a minute,
   * so one read is one page: a read below a bound (`olderThan`, `until`)
   * answers the newest of the thread's first page, and any other read answers
   * the oldest `limit` from the thread's start or just after `newerThan`. A
   * longer thread is read on with `newerThan`, each page asking Slack from
   * there, until a read comes back empty.
   */
  private readThread = Effect.fn("SlackChats.readThread")(function* (
    this: SlackChats,
    channelId: string,
    threadTs: string,
    read: TalkHistoryRead,
  ) {
    const oldest = read.newerThan;
    const page = yield* this.gates.replies.run(
      SlackWorkspace.use((slack) =>
        slack.conversationReplies({
          channel: channelId,
          ts: threadTs,
          limit: HISTORY_PAGE,
          ...(oldest ? { oldest } : {}),
        }),
      ),
    );
    const wires = page.messages.filter((wire) => isSaid(wire.subtype));
    const names = yield* this.namesOf(wires);
    const messages: ChannelMessage[] = [];
    for (const wire of wires) {
      if (!withinRead(wire.ts, read)) continue;
      const message = yield* this.messageIn(channelId, wire, names);
      if (message) messages.push(message);
    }
    // A page Slack goes on from that held nothing Rome reads, such as only
    // file shares with no text, must not read as the thread's end.
    const lastRaw = page.messages.at(-1)?.ts;
    if (messages.length === 0 && page.nextCursor && lastRaw) {
      return yield* cannot(
        `Slack's page of thread ${channelId}:${threadTs} held only messages Rome does not read, such as files with no text, and the thread goes on. Read on with newerThan=${lastRaw}, which read_thread and conversations.replies take as cursor.`,
      );
    }
    messages.sort((a, b) => compareTs(tsOfId(b.messageId), tsOfId(a.messageId)));
    // A read on from a message answers the messages just after it, whatever
    // bounds it above.
    const below =
      read.newerThan === undefined && (read.olderThan !== undefined || read.until !== undefined);
    return below
      ? messages.slice(0, read.limit)
      : messages.slice(Math.max(0, messages.length - read.limit));
  });

  /** The channels the app is a member of, by name, a page at a time: those
   *  whose name holds `query`, when it is given. */
  channels = Effect.fn("SlackChats.channels")(function* (
    this: SlackChats,
    input: { query?: string; cursor?: string; limit: number },
  ) {
    const query = input.query?.replace(/^#/, "").toLocaleLowerCase();
    const channels = yield* this.memberChannels.list();
    return directoryPage(
      channels.filter((channel) => !query || channel.name.toLocaleLowerCase().includes(query)),
      input,
    );
  });

  /** The names of the authors of `wires` but the app's own bot, each looked
   *  up once and all together. A page is answered without the names Slack
   *  has not given within {@link NAME_WAIT_MS}, so a slow lookup never holds
   *  up a read. Each lookup runs in the scope the read is given, apart from
   *  the read: a read that stops waiting leaves it running and its late answer
   *  is still kept, and closing that scope ends it. */
  private namesOf(wires: readonly SlackWireMessage[]) {
    const authors = new Set(
      wires.flatMap((wire) =>
        wire.user && wire.user !== this.config.botUserId ? [wire.user] : [],
      ),
    );
    const named = Effect.forEach(
      authors,
      (id) =>
        Effect.forkScoped(this.member(id)).pipe(
          Effect.flatMap(Fiber.join),
          Effect.timeoutOption(NAME_WAIT_MS),
          Effect.map((name) => [id, Option.getOrElse(name, () => ({}))] as const),
        ),
      { concurrency: "unbounded" },
    );
    return Effect.map(named, (pairs) => new Map(pairs));
  }

  /** What is known of `user` for a read: the workspace they were heard
   *  under, which a read keeps over the directory's, or else the directory's
   *  answer. */
  private memberOf(user: string | undefined, names: Map<string, SlackMember>): SlackMember {
    if (!user) return {};
    const named = names.get(user) ?? {};
    const heard = this.heardWorkspaces.get(user);
    if (!heard) {
      return this.config.assumeOwnWorkspace && !named.teamId?.startsWith("T")
        ? { ...named, teamId: this.config.teamId }
        : named;
    }
    const { teams: _teams, ...rest } = named;
    return { ...rest, teamId: heard };
  }

  /** Keeps the workspace `user` was heard under. */
  rememberWorkspace(user: string, workspace: string): void {
    this.heardWorkspaces.delete(user);
    if (this.heardWorkspaces.size >= USER_NAME_CACHE_SIZE) {
      const oldest = this.heardWorkspaces.keys().next().value;
      if (oldest !== undefined) this.heardWorkspaces.delete(oldest);
    }
    this.heardWorkspaces.set(user, workspace);
  }

  /** A member's name, best effort: a failed lookup leaves the message unnamed. */
  private askSlackForName(userId: string) {
    return SlackWorkspace.use((slack) => slack.userName(userId)).pipe(
      Effect.catch((error) =>
        Effect.sync((): SlackMember => {
          if (error instanceof SlackCredentialRefused) this.config.refused?.(error);
          log.warn("slack user lookup failed", { error: error.message });
          return {};
        }),
      ),
    );
  }
}

/** The `ts` a read's bound names. A broadcast reply's id names its thread too,
 *  as `<thread ts>:<ts>`; its place in the timeline is its own ts. */
function boundOf(field: "olderThan" | "newerThan", id: string | undefined) {
  const ts = id === undefined ? undefined : /^(?:\d+\.\d+:)?(\d+\.\d+)$/.exec(id)?.[1];
  return id === undefined || ts !== undefined
    ? Effect.succeed(ts)
    : Effect.fail(
        cannot(`${field} "${id}" is no Slack message id here: one looks like 1700000000.000100`),
      );
}
