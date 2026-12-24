import { Cache, Deferred, Effect, Exit, Fiber, type Scope } from "effect";
import { platformOf } from "../../platform.js";
import type {
  CardActionEvent,
  EventMap,
  EventName,
  HttpInstance,
  LarkChannel,
  LarkChannelError,
  Logger,
  NormalizedMessage as LarkMessage,
} from "@larksuiteoapi/node-sdk";
import { isStopCommand } from "@rome-os/app-runtime";
import {
  answeringAgentOf,
  describeAnsweringAgent,
  storedAgentChoice,
} from "../../../chats/connected-accounts/account-agents.js";
import { preserveMentionOnlyText } from "../../../participation/mention-only.js";
import type { OutgoingMessage } from "../../../types.js";
import { createLogger } from "../../../logger.js";
import { KeyedMutex } from "../../../lib/keyed-mutex.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import type * as connections from "../../messaging/message.js";
import { refuseAttachments, replyToShaped, textToSend } from "../../outbound/send-refusals.js";
import type {
  ChatDescriptor,
  ChatId,
  ChatSettingsControl,
  ChatSettingsSnapshot,
  MessageReceipt,
  SettingsActor,
} from "@rome-os/app-runtime";
import { requireOnFirstUse } from "../../../lib/require-on-first-use.js";
import { feishuRuntime } from "./run.js";

// The Lark SDK loads when a Feishu connection first needs it, not with every boot.
const larkSdk =
  requireOnFirstUse<typeof import("@larksuiteoapi/node-sdk")>("@larksuiteoapi/node-sdk");

/** The bot's id in a message, while the SDK does not know the bot's own. */
const UNKNOWN_BOT = "feishu:bot";

const log = createLogger("feishu");
const PROCESSING_REACTION_EMOJI = "Typing";
/** A Feishu or Lark message id, such as `om_dc13264520392913993dd051dba21dcf`. */
const FEISHU_MESSAGE_ID = /^om_[\w-]+$/;
/** How long a group message waits on its name lookup. */
const CHAT_NAME_TIMEOUT_MS = 5_000;
/** How long a failed name lookup stands before the next message retries it. */
const CHAT_NAME_RETRY_MS = 10 * 60_000;
/** How long Feishu may take to answer one request in full. The SDK sets no limit of
 *  its own, and sends a long message as several requests. */
const REQUEST_TIMEOUT_MS = 15_000;
/** Feishu content types whose bot mention can be the whole message. */
const TEXT_BEARING_CONTENT_TYPES: ReadonlySet<string> = new Set(["text", "post"]);

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  /** "feishu" = open.feishu.cn (China), "lark" = open.larksuite.com
   *  (International). Defaults to "feishu". */
  domain?: "feishu" | "lark";
  connectionId?: string;
  chatSettings?: ChatSettingsControl & {
    observe?(descriptor: ChatDescriptor): void;
  };
  /** Reports that `presser` pressed a card or asked for one. Rome runs `answer`,
   *  told what a change they make is recorded as, when they are let in, and
   *  answers whether it ran. Absent, nothing is answered. */
  pressed?: (
    presser: { platform: string; id: string; installation?: string },
    answer: (by: SettingsActor["kind"]) => Promise<void>,
  ) => Promise<boolean>;
  listAgents?: () => string[];
  /** The agent linked to this adapter's channel, as `accountAgentResolver`
   *  answers it. Absent, the channel reads as one that takes no link. */
  accountAgent?: () => string | null | undefined;
  /** Whether an agent is loaded, aliases included. Absent, every agent counts
   *  as loaded. */
  hasAgent?: (name: string) => boolean;
}

/** How the long connection fails: Feishu refused the app's credential, or
 *  anything else. */
export type FeishuFault = CredentialRejected | Disconnected;

/** What the Lark SDK threw or reported, as the failure it is. */
export function feishuFault(cause: unknown): FeishuFault {
  return isFeishuAuthError(cause)
    ? new CredentialRejected({ grant: "app", cause })
    : new Disconnected(cause);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * True iff `err` is a Feishu "credential refused" — the app's tenant-access-token
 * could not be minted / was rejected (bad appId/appSecret or a revoked app). We
 * recognize it via the SDK's `permission_denied` {@link LarkChannelError} code
 * and the Feishu auth error codes (10003 app_ticket, 99991663/99991664/99991679
 * tenant-access-token). This is the ONLY Feishu signal that maps to grant
 * state; every other websocket/transport failure is a `Disconnected`.
 */
export function isFeishuAuthError(err: unknown): boolean {
  if (err instanceof larkSdk().LarkChannelError && err.code === "permission_denied") return true;
  const code = extractFeishuErrorCode(err);
  if (code !== null && FEISHU_AUTH_ERROR_CODES.has(code)) return true;
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /\b(invalid app_secret|app not exist|access token|permission denied)\b/i.test(message);
}

const FEISHU_AUTH_ERROR_CODES = new Set<number>([10003, 99991663, 99991664, 99991679]);

function extractFeishuErrorCode(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  const record = err as { code?: unknown; response?: { data?: { code?: unknown } } };
  const direct = typeof record.code === "number" ? record.code : null;
  if (direct !== null) return direct;
  const nested = record.response?.data?.code;
  return typeof nested === "number" ? nested : null;
}

interface FeishuChannelConfig {
  chatName?: string;
  mode?: "allow" | "ignore";
  requireMention?: boolean;
  autoThread?: boolean;
  /** A patch key only. A read reports the agent in `storedAgent` and
   *  `answeringAgent`, and only when asked for them. */
  agentName?: string;
  /** The group's stored agent, "main" for a pin to main. */
  storedAgent?: string;
  /** The agent that answers the group, null when none does. */
  answeringAgent?: string | null;
  updatedAt?: string;
  updatedBy?: string;
}

/**
 * The transport seam: tests inject a fake LarkChannel instead of module-mocking
 * the SDK. Mirrors the `createBot` injection in {@link TelegramAdapter}.
 */
export type CreateLarkChannel = (config: FeishuConfig) => LarkChannel;

/** What the Lark SDK hears in a group: every message, mentioned or not, and a
 *  mention of everyone. Rome records them all and the wake gate decides. The
 *  SDK's own default drops a group message that does not mention the bot. */
export const HEAR_EVERY_GROUP_MESSAGE = {
  requireMention: false,
  respondToMentionAll: true,
} as const;

/** The Lark SDK channel for app `config`. */
export function createLarkChannel(config: FeishuConfig): LarkChannel {
  return larkSdk().createLarkChannel({
    httpInstance: limitedHttp(),
    appId: config.appId,
    appSecret: config.appSecret,
    domain: config.domain === "lark" ? larkSdk().Domain.Lark : larkSdk().Domain.Feishu,
    transport: "websocket",
    outbound: { markdownConverter: "builtin" },
    // Populate `raw` on normalized events so the inbound message's `raw`
    // carries the real wire-level payload (e.g. for media not surfaced in
    // the normal shape).
    includeRawEvent: true,
    logger: secretFreeLogger(),
    loggerLevel: larkSdk().LoggerLevel.warn,
    policy: HEAR_EVERY_GROUP_MESSAGE,
  });
}

/** The SDK's HTTP client, where a request that is not fully answered within
 *  {@link REQUEST_TIMEOUT_MS} fails. The SDK does not send it again, since
 *  Feishu may have taken it. */
function limitedHttp(): HttpInstance {
  const http = larkSdk().defaultHttpInstance.create();
  http.interceptors.request.use((config) => {
    config.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    return config;
  });
  http.interceptors.response.use(
    // The SDK expects its own instance's answers: the body alone, or with the
    // headers when a call asks for them.
    (response) =>
      "$return_headers" in response.config && response.config.$return_headers
        ? { data: response.data, headers: response.headers }
        : response.data,
    (error) => {
      if (!error?.config?.signal?.aborted) throw error;
      // The SDK sends a request again unless it knows the failure for a timeout.
      throw Object.assign(new Error(`Feishu request timeout after ${REQUEST_TIMEOUT_MS} ms`), {
        code: "ETIMEDOUT",
      });
    },
  );
  return http;
}

/** The SDK's logger, with each error as its message alone. The error of a
 *  failed token request holds that request, app secret included. */
function secretFreeLogger(): Logger {
  const { defaultLogger } = larkSdk();
  const shown = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(shown) : value instanceof Error ? value.message : value;
  return {
    ...defaultLogger,
    error: (...values) => defaultLogger.error(...values.map(shown)),
    warn: (...values) => defaultLogger.warn(...values.map(shown)),
  };
}

/**
 * Feishu / Lark channel adapter.
 *
 * Built on the official SDK's high-level {@link LarkChannel} — the same engine
 * the official OpenClaw Feishu plugin uses. It runs the long connection
 * (WebSocket), so no public URL/webhook is needed, and owns the parts we'd
 * otherwise hand-roll:
 *
 * - inbound `on("message")` events arrive already normalized (sender name,
 *   resolved chat type, structured mentions). The adapter maps each onto a
 *   Connections message whose `raw` is the SDK's wire event, so the
 *   Connection integration delivers it as it is;
 * - outbound `send(..., { markdown })` runs the SDK's builtin converter, which
 *   renders the text as a Feishu rich-text post so bold/lists/code/headings
 *   display correctly. Agent output is Markdown by design, so every reply takes
 *   this path — no need to sniff whether a given message "looks like" Markdown.
 *
 * Media attachments remain out of scope (text/post only).
 */
export class FeishuAdapter {
  private readonly channel: LarkChannel;
  private handler?: (msg: connections.Message) => Promise<void>;
  /** Holds each chat's messages in arrival order until they are delivered. */
  private readonly hearing = new KeyedMutex();
  private readonly connectionId?: string;
  private readonly chatSettings?: ChatSettingsControl & {
    observe?(descriptor: ChatDescriptor): void;
  };
  private readonly pressed: NonNullable<FeishuConfig["pressed"]>;
  private readonly listAgents?: () => string[];
  private readonly accountAgent?: () => string | null | undefined;
  private readonly hasAgent?: (name: string) => boolean;
  private readonly observedConversations = new Map<
    string,
    { id: string; displayName: string; kind: "group" | "channel" }
  >();
  /** Group names fetched from Feishu, by chat id. A failed lookup stands for
   *  {@link CHAT_NAME_RETRY_MS} before a message retries it. */
  private readonly chatNames = feishuRuntime.runSync(
    Cache.makeWith((chatId: string) => this.lookUpChatName(chatId), {
      capacity: Number.POSITIVE_INFINITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value ? Number.POSITIVE_INFINITY : CHAT_NAME_RETRY_MS,
    }),
  );
  /** The platform this app's senders are accounts on: Lark for a Lark app,
   *  Feishu otherwise. */
  private readonly platform: string;

  constructor(config: FeishuConfig, createChannel: CreateLarkChannel = createLarkChannel) {
    this.channel = createChannel(config);
    this.platform = platformOf("feishu", config.domain);
    this.connectionId = config.connectionId;
    this.chatSettings = config.chatSettings;
    this.pressed = config.pressed ?? (async () => false);
    this.listAgents = config.listAgents;
    this.accountAgent = config.accountAgent;
    this.hasAgent = config.hasAgent;
  }

  /**
   * Opens the long connection for as long as the scope is open. Succeeds once
   * it is up, with an Effect that fails when the connection reports an error.
   *
   * A message being handled when the scope closes is still delivered.
   */
  readonly open: Effect.Effect<Effect.Effect<never, FeishuFault>, FeishuFault, Scope.Scope> =
    Effect.gen({ self: this }, function* () {
      const failed = yield* Deferred.make<never, FeishuFault>();
      const connecting = yield* this.connection;
      // The listeners are on before Feishu can answer, and off before the
      // connection closes.
      yield* this.hear("message", (msg) =>
        // Handling a message waits on its chat's settings and name, so each
        // chat's messages are handled one after another and delivered in the
        // order they arrived (the order contract of MessagingClient.receive).
        this.hearing.runExclusive(msg.chatId, () => this.handleMessage(msg)),
      );
      yield* this.hear("cardAction", (evt) => this.handleCardAction(evt));
      yield* this.hear("error", (err) => {
        log.error("lark channel error", { error: describe(err) });
        Deferred.doneUnsafe(failed, Effect.fail(feishuFault(err)));
      });
      // Awaited, so bad credentials fail here rather than silently dropping
      // events.
      yield* Fiber.join(connecting);
      log.info("feishu adapter started");
      return Deferred.await(failed);
    });

  /** The long connection being opened, ended with the scope. The SDK can't
   *  give up on opening one, so one still being opened then is ended as soon
   *  as it is up, with nobody waiting on it. Nor does anyone wait after a
   *  failure: ending waits for the messages being handled, and one that hangs
   *  would keep Rome from shutting down. */
  private readonly connection = Effect.acquireRelease(
    Effect.forkDetach(
      Effect.tryPromise({ try: () => this.channel.connect(), catch: feishuFault }).pipe(
        // The SDK keeps trying after connect() fails, and disconnect() does
        // nothing for a channel that never connected.
        Effect.onError(() => Effect.sync(() => this.channel.rawWsClient?.close())),
      ),
    ),
    (connecting, exit) => {
      const ended = Fiber.await(connecting).pipe(
        Effect.andThen(Effect.promise(() => this.channel.disconnect())),
        Effect.andThen(Effect.sync(() => log.info("feishu adapter stopped"))),
      );
      const failed = Exit.isFailure(exit) && !Exit.hasInterrupts(exit);
      return failed || !connecting.pollUnsafe() ? Effect.forkDetach(ended) : ended;
    },
  );

  private hear<K extends EventName>(
    event: K,
    handler: EventMap[K],
  ): Effect.Effect<void, never, Scope.Scope> {
    return Effect.acquireRelease(
      Effect.sync(() => this.channel.on(event, handler)),
      (off) => Effect.sync(off),
    );
  }

  async send(chatId: ChatId, message: OutgoingMessage): Promise<MessageReceipt> {
    refuseAttachments("feishu", message);
    const text = textToSend("feishu", message);
    const replyTo = replyToShaped("feishu", message.replyToMessageId, FEISHU_MESSAGE_ID);
    const threadId: string = chatId;

    // Agent output is Markdown; let the SDK render it as a rich-text post.
    const opts = replyTo
      ? {
          replyTo,
          replyInThread: await this.repliesInThread(threadId),
        }
      : undefined;

    try {
      const sent = (await this.channel.send(threadId, { markdown: text }, opts)) as unknown as {
        messageId?: string;
        message_id?: string;
      };
      log.info("message sent", { threadId });
      const messageId = sent?.messageId ?? sent?.message_id;
      return { chatId, ...(messageId ? { messageId } : {}) };
    } catch (err) {
      log.error("failed to send message", {
        threadId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  private async repliesInThread(chatId: string): Promise<boolean> {
    return (await this.getChannelConfig(chatId)).autoThread ?? true;
  }

  onInbound(handler: (msg: connections.Message) => Promise<void>): void {
    this.handler = handler;
  }

  async addProcessingReaction(messageId: string): Promise<string | null> {
    return this.channel.addReaction(messageId, PROCESSING_REACTION_EMOJI);
  }

  async removeProcessingReaction(messageId: string, reactionId: string): Promise<void> {
    await this.channel.removeReaction(messageId, reactionId);
  }

  private async handleMessage(m: LarkMessage): Promise<void> {
    if (!this.handler) return;

    // Skip the bot's own messages to avoid loops (the SDK knows its identity
    // once connected).
    if (m.senderId && m.senderId === this.channel.botIdentity?.openId) return;

    // MVP: text-bearing messages only. Media-only messages arrive with empty
    // content and are dropped until attachment support lands. The SDK strips
    // the bot mention, so a text or rich-text post that was only the mention
    // is restored as the visible mention instead of being dropped.
    const commandText = stripMentionPlaceholders(m.content ?? "", m.mentions);
    const resolvedText = resolveMentions(m.content ?? "", m.mentions);
    const text =
      m.mentionedBot && isStopCommand(commandText)
        ? "/stop"
        : preserveMentionOnlyText(
            resolvedText,
            m.mentionedBot && TEXT_BEARING_CONTENT_TYPES.has(m.rawContentType),
            this.channel.botIdentity?.name,
          );
    if (!text) return;
    const threadType = m.chatType === "p2p" ? "private" : "group";
    // Only a delivered message waits on the name; a dropped one starts the lookup.
    const chatName = threadType === "group" ? this.observeGroup(m.chatId) : undefined;

    if (threadType === "group") {
      if (isSettingsRequest(text) && m.mentionedBot) {
        const answered = await this.pressed({ platform: this.platform, id: m.senderId }, () =>
          this.sendGroupConfigCard(m.chatId, m.messageId),
        );
        // An ask from anyone else is a message like any other of theirs.
        if (answered) return;
      }
      // Whether Rome keeps the message, in a group switched off too, is
      // Rome's call, and whether it wakes the agent the wake gate's.
      this.observeChat(m.chatId);
    }

    const name = await chatName;
    // The group's agent is not stamped on the message. Rome's message
    // answer reads it from the chat settings.
    // The bot's own id, which its mentions name. Before the SDK knows it, a
    // mention of the bot still names the bot, by this stand-in.
    const me = this.channel.botIdentity?.openId ?? UNKNOWN_BOT;
    const mentions = new Set(
      m.mentions.map((each) => each.openId).filter((id): id is string => Boolean(id)),
    );
    if (m.mentionedBot) mentions.add(me);
    const msg: connections.Message = {
      id: m.messageId,
      where: {
        chatId: m.chatId as ChatId,
        kind: threadType === "private" ? "direct" : "group",
        ...(name ? { name } : {}),
      },
      sender: { accountId: m.senderId, ...(m.senderName ? { name: m.senderName } : {}) },
      content: { text, attachments: [] },
      receivedBy: me,
      // @all is not an individual account, so it is not among them.
      mentions: [...mentions],
      ...(m.replyToMessageId ? { replyTo: { messageId: m.replyToMessageId } } : {}),
      saidAt: new Date(m.createTime),
      raw: m.raw ?? m,
    };

    log.info("message received", { from: msg.sender.accountId, chatId: msg.where.chatId });

    try {
      await this.handler(msg);
    } catch (err) {
      log.error("message handler error", {
        messageId: msg.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async handleCardAction(evt: CardActionEvent): Promise<void> {
    const value = evt.action.value;
    if (isFeishuGroupConfigAction(value)) {
      await this.pressed({ platform: this.platform, id: evt.operator.openId }, (by) =>
        this.handleGroupConfigAction(evt, by),
      );
    }
  }

  /** Record the group for the settings list, under its id until its name arrives. */
  private observeGroup(chatId: string): Promise<string | undefined> {
    if (!this.observedConversations.has(chatId)) {
      this.observedConversations.set(chatId, { id: chatId, displayName: chatId, kind: "group" });
    }
    return this.resolveChatName(chatId);
  }

  /** The group's human-facing name, or undefined when Feishu cannot return one. */
  private resolveChatName(chatId: string): Promise<string | undefined> {
    return feishuRuntime.runPromise(Cache.get(this.chatNames, chatId));
  }

  private readonly lookUpChatName = Effect.fnUntraced(function* (
    this: FeishuAdapter,
    chatId: string,
  ) {
    // Apart from the wait: a lookup that answers after the timeout still
    // names later messages.
    const asked = yield* Effect.forkDetach(this.askForChatName(chatId));
    return yield* Fiber.join(asked).pipe(
      Effect.timeout(CHAT_NAME_TIMEOUT_MS),
      Effect.catch((error) =>
        Effect.sync(() => {
          log.warn("failed to fetch Feishu chat name", {
            chatId,
            error: describe(error.cause ?? error),
          });
          return undefined;
        }),
      ),
    );
  });

  private readonly askForChatName = Effect.fnUntraced(function* (
    this: FeishuAdapter,
    chatId: string,
  ) {
    const name = yield* Effect.tryPromise(async () =>
      (await this.channel.getChatInfo(chatId)).name?.trim(),
    );
    // The SDK reports some failed calls as a chat with no name.
    if (!name) return yield* Effect.fail(new Error("Feishu returned no chat name"));
    this.observedConversations.set(chatId, { id: chatId, displayName: name, kind: "group" });
    yield* Cache.set(this.chatNames, chatId, name);
    return name;
  });

  listObservedConversations() {
    return [...this.observedConversations.values()];
  }

  private async sendGroupConfigCard(
    chatId: string,
    replyToMessageId: string,
    error?: string,
  ): Promise<void> {
    const cfg = await this.getChannelConfig(chatId, true);
    await this.channel.send(
      chatId,
      {
        card: buildGroupConfigCard(chatId, cfg, this.getAgentOptions(preselectedAgent(cfg)), error),
      },
      {
        replyTo: replyToMessageId,
      },
    );
  }

  private async handleGroupConfigAction(
    evt: CardActionEvent,
    by: SettingsActor["kind"],
  ): Promise<void> {
    const value = evt.action.value;
    if (!isFeishuGroupConfigAction(value)) return;
    if (!this.chatSettings || !this.connectionId) {
      await this.sendGroupConfigStatus(
        evt.chatId,
        evt.messageId,
        "Conversation settings are unavailable.",
      );
      return;
    }
    const op = typeof value.op === "string" ? value.op : "save";
    const patch = this.buildGroupConfigPatch(op, value, evt.raw);

    if (patch === undefined) {
      await this.sendGroupConfigStatus(
        evt.chatId,
        evt.messageId,
        "This settings card is outdated. Send `@Rome settings` again and use Save.",
      );
      return;
    }

    // Saving the agent the card showed leaves routing alone, so a group with no
    // choice keeps following the link, an agent switched since the card was sent included.
    if (patch?.agentName && patch.agentName === value.shown) delete patch.agentName;
    if (patch?.agentName) {
      const available = this.listAgents?.();
      if (available && !available.includes(patch.agentName)) {
        await this.sendGroupConfigStatus(
          evt.chatId,
          evt.messageId,
          `Agent "${patch.agentName}" is not loaded.`,
        );
        return;
      }
    }

    const next = await this.updateChannelConfig(evt.chatId, patch, {
      kind: by,
      id: evt.operator.name ?? "feishu-card",
    });
    log.info("updated Feishu group configuration", {
      chatId: evt.chatId,
      op,
      mode: next.mode ?? "allow",
      requireMention: next.requireMention ?? true,
      autoThread: next.autoThread ?? true,
      answeringAgent: next.answeringAgent ?? null,
      operator: evt.operator.openId,
    });
    await this.sendGroupConfigStatus(
      evt.chatId,
      evt.messageId,
      formatGroupConfigConfirmation(next),
    );
  }

  private async sendGroupConfigStatus(
    chatId: string,
    replyToMessageId: string,
    text: string,
  ): Promise<void> {
    try {
      await this.channel.send(chatId, { markdown: text }, { replyTo: replyToMessageId });
    } catch (err) {
      log.error("failed to send Feishu group config status", {
        chatId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** An empty or missing select leaves routing alone. Reset clears it. */
  private buildAgentPatch(agentName: unknown): Partial<FeishuChannelConfig> {
    const requestedAgent = typeof agentName === "string" ? agentName.trim() : "";
    return requestedAgent ? { agentName: requestedAgent } : {};
  }

  private buildGroupConfigPatch(
    op: string,
    value: Record<string, unknown>,
    raw: unknown,
  ): Partial<FeishuChannelConfig> | null | undefined {
    if (op === "reset") return null;
    if (op !== "save") return undefined;

    const patch: Partial<FeishuChannelConfig> = {
      ...this.buildAgentPatch(extractCardActionField(value, raw, "agentName")),
    };

    const groupPolicy = extractCardActionField(value, raw, "groupPolicy");
    if (groupPolicy === "active") patch.mode = undefined;
    if (groupPolicy === "disabled") patch.mode = "ignore";

    const replyTrigger = extractCardActionField(value, raw, "replyTrigger");
    if (replyTrigger === "mention") patch.requireMention = undefined;
    if (replyTrigger === "all") patch.requireMention = false;

    const replyPlacement = extractCardActionField(value, raw, "replyPlacement");
    if (replyPlacement === "thread") patch.autoThread = undefined;
    if (replyPlacement === "inline") patch.autoThread = false;

    return patch;
  }

  private getAgentOptions(currentAgent?: string): string[] {
    return Array.from(
      new Set(["main", currentAgent, ...(this.listAgents?.() ?? [])].filter(Boolean)),
    )
      .map(String)
      .slice(0, 20);
  }

  private agentsOf(
    snapshot: Pick<ChatSettingsSnapshot, "effective" | "overrides">,
  ): Pick<FeishuChannelConfig, "storedAgent" | "answeringAgent"> {
    const storedAgent = storedAgentChoice(snapshot);
    return {
      storedAgent,
      answeringAgent: answeringAgentOf(this.accountAgent?.(), storedAgent, "group", this.hasAgent),
    };
  }

  /** Tells the chat settings which group `chatId` is, by the name Rome has
   *  seen for it, and answers that description. */
  private observeChat(chatId: string): ChatDescriptor | undefined {
    if (!this.connectionId) return undefined;
    const observed = this.observedConversations.get(chatId);
    const descriptor: ChatDescriptor = {
      ref: { connectionId: this.connectionId, chatId: chatId as ChatId },
      connectionKind: "feishu",
      service: "feishu",
      kind: observed?.kind ?? "group",
      displayName: observed?.displayName ?? chatId,
    };
    this.chatSettings?.observe?.(descriptor);
    return descriptor;
  }

  /** The group's settings. `withAgents` adds `storedAgent` and
   *  `answeringAgent`, which read the link and the loaded agents. */
  private async getChannelConfig(chatId: string, withAgents = false): Promise<FeishuChannelConfig> {
    const descriptor = this.observeChat(chatId);
    if (!this.chatSettings || !descriptor) {
      return withAgents
        ? { answeringAgent: answeringAgentOf(this.accountAgent?.(), undefined, "group") }
        : {};
    }
    const snapshot = await this.chatSettings.get(descriptor.ref);
    return {
      chatName: descriptor.displayName,
      mode: snapshot.effective.enabled ? "allow" : "ignore",
      requireMention: snapshot.effective.activation.mode === "mention",
      autoThread: snapshot.effective.replies.placement === "thread",
      ...(withAgents ? this.agentsOf(snapshot) : {}),
      updatedAt: snapshot.updatedAt,
      updatedBy: snapshot.updatedBy?.displayName ?? snapshot.updatedBy?.id,
    };
  }

  private async updateChannelConfig(
    chatId: string,
    patch: Partial<FeishuChannelConfig> | null,
    actor: SettingsActor,
  ): Promise<FeishuChannelConfig> {
    if (!this.chatSettings || !this.connectionId) return {};
    const current = await this.getChannelConfig(chatId);
    const ref = { connectionId: this.connectionId, chatId: chatId as ChatId };
    if (patch === null) {
      const saved = await this.chatSettings.reset({
        ref,
        actor,
      });
      return {
        mode: saved.effective.enabled ? "allow" : "ignore",
        requireMention: saved.effective.activation.mode === "mention",
        autoThread: saved.effective.replies.placement === "thread",
        ...this.agentsOf(saved),
      };
    }
    const set: import("@rome-os/app-runtime").PartialChatSettings = {};
    const clear: import("@rome-os/app-runtime").ChatSettingField[] = [];
    const owns = (key: keyof FeishuChannelConfig) => Object.hasOwn(patch, key);
    if (owns("mode")) {
      if (patch.mode === "ignore") set.enabled = false;
      else clear.push("enabled");
    }
    if (owns("requireMention")) {
      if (patch.requireMention === false) (set.activation ??= {}).mode = "all";
      else clear.push("activation.mode");
    }
    if (owns("autoThread")) {
      if (patch.autoThread === false) (set.replies ??= {}).placement = "inline";
      else clear.push("replies.placement");
    }
    // A patch carries an agent only to set one. Reset clears it.
    if (patch.agentName) (set.routing ??= {}).agentName = patch.agentName;
    await this.chatSettings.update({
      ref,
      set,
      clear,
      actor,
    });
    return this.getChannelConfig(chatId, true).then((saved) => ({ ...current, ...saved }));
  }
}

/**
 * Replace `@_user_N` / `@_all` mention placeholders the SDK leaves in `content`
 * with the resolved display name from its structured `mentions`, so the agent
 * sees clean prose. A no-op when there are no mentions.
 */
export function resolveMentions(
  content: string,
  mentions: Array<{ key?: string; name?: string }>,
): string {
  let text = content;
  for (const mention of mentions) {
    if (mention.key && mention.name) text = text.split(mention.key).join(mention.name);
  }
  return text.trim();
}

function stripMentionPlaceholders(
  content: string,
  mentions: Array<{ key?: string; name?: string }>,
): string {
  let text = content;
  for (const mention of mentions) {
    if (mention.key) text = text.split(mention.key).join("");
  }
  return text.trim();
}

function buildGroupConfigCard(
  chatId: string,
  cfg: FeishuChannelConfig,
  agentOptions: string[],
  error?: string,
): object {
  const agent = preselectedAgent(cfg);
  const groupPolicy = cfg.mode === "ignore" ? "disabled" : "active";
  const requireMention = cfg.requireMention ?? true;
  const autoThread = cfg.autoThread ?? true;
  const elements: object[] = [];

  if (error) {
    elements.push({
      tag: "div",
      text: { tag: "plain_text", content: error },
    });
  }
  if (cfg.answeringAgent === null) {
    elements.push({
      tag: "div",
      text: {
        tag: "plain_text",
        content: "No agent answers in this group: this account has no agent, or it is not loaded.",
      },
    });
  } else if (cfg.storedAgent && cfg.storedAgent !== cfg.answeringAgent) {
    // In a group, only a stored agent that is not loaded yields to the link.
    elements.push({
      tag: "div",
      text: {
        tag: "plain_text",
        content: `${cfg.storedAgent} is not loaded, so ${cfg.answeringAgent} answers instead.`,
      },
    });
  }

  elements.push({
    tag: "form",
    name: "rome_feishu_group_config",
    elements: [
      fieldRow("Agent:", {
        tag: "select_static",
        name: "agentName",
        placeholder: { tag: "plain_text", content: "Route to agent" },
        ...(agent ? { initial_option: agent } : {}),
        options: agentOptions.map((name) => ({
          text: { tag: "plain_text", content: name },
          value: name,
        })),
      }),
      fieldRow("Group policy:", {
        tag: "select_static",
        name: "groupPolicy",
        placeholder: { tag: "plain_text", content: "Group policy" },
        initial_option: groupPolicy,
        options: [
          {
            text: { tag: "plain_text", content: "Active" },
            value: "active",
          },
          {
            text: { tag: "plain_text", content: "Disabled" },
            value: "disabled",
          },
        ],
      }),
      fieldRow("Reply trigger:", {
        tag: "select_static",
        name: "replyTrigger",
        placeholder: { tag: "plain_text", content: "Reply trigger" },
        initial_option: requireMention ? "mention" : "all",
        options: [
          {
            text: { tag: "plain_text", content: "@ only" },
            value: "mention",
          },
          {
            text: { tag: "plain_text", content: "Every message" },
            value: "all",
          },
        ],
      }),
      fieldRow("Reply placement:", {
        tag: "select_static",
        name: "replyPlacement",
        placeholder: { tag: "plain_text", content: "Reply placement" },
        initial_option: autoThread ? "thread" : "inline",
        options: [
          {
            text: { tag: "plain_text", content: "Thread" },
            value: "thread",
          },
          {
            text: { tag: "plain_text", content: "Inline" },
            value: "inline",
          },
        ],
      }),
      {
        tag: "button",
        action_type: "form_submit",
        name: "save_group_settings",
        type: "primary",
        text: { tag: "plain_text", content: "Save" },
        value: {
          action: "configure_feishu_group",
          op: "save",
          chatId,
          ...(agent ? { shown: agent } : {}),
        },
      },
      {
        tag: "button",
        action_type: "form_submit",
        name: "reset_group_settings",
        text: { tag: "plain_text", content: "Reset" },
        value: { action: "configure_feishu_group", op: "reset", chatId },
      },
    ],
  });

  return {
    config: { wide_screen_mode: true },
    header: {
      template: error ? "red" : "blue",
      title: { tag: "plain_text", content: "Rome group settings" },
    },
    elements,
  };
}

/** The agent the card's select starts on: the stored choice, or else the
 *  answering agent. */
function preselectedAgent(cfg: FeishuChannelConfig): string | undefined {
  return cfg.storedAgent ?? cfg.answeringAgent ?? undefined;
}

function fieldRow(label: string, control: object): object {
  return {
    tag: "column_set",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        elements: [{ tag: "markdown", content: label }],
      },
      {
        tag: "column",
        width: "weighted",
        weight: 2,
        vertical_align: "center",
        elements: [control],
      },
    ],
  };
}

function formatGroupConfigConfirmation(cfg: FeishuChannelConfig): string {
  return [
    "Feishu group settings updated.",
    `Agent: ${describeAnsweringAgent(cfg.answeringAgent ?? null)}`,
    `Group policy: ${cfg.mode === "ignore" ? "Disabled" : "Active"}`,
    `Reply trigger: ${(cfg.requireMention ?? true) ? "@ only" : "Every message"}`,
    `Reply placement: ${(cfg.autoThread ?? true) ? "Thread" : "Inline"}`,
  ].join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFeishuGroupConfigAction(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  return value.action === "configure_feishu_group";
}

function isSettingsRequest(text: string): boolean {
  return /(^|\s)(settings?|config|configure|设置|配置)(\s|$)/i.test(text.trim());
}

function extractStringField(value: unknown, field: string): string | null {
  if (!isRecord(value)) return null;
  const direct = value[field];
  if (typeof direct === "string" || typeof direct === "number") return String(direct);

  for (const key of ["form_value", "formValue", "formValues", "form"]) {
    const form = value[key];
    if (!isRecord(form)) continue;
    const nested = form[field];
    if (typeof nested === "string" || typeof nested === "number") return String(nested);
  }

  const action = value.action;
  if (isRecord(action)) {
    const nested = extractStringField(action, field);
    if (nested) return nested;
  }

  return null;
}

function extractCardActionField(
  value: Record<string, unknown>,
  raw: unknown,
  field: string,
): string | null {
  return extractStringField(value, field) ?? extractStringField(raw, field);
}
