// How Rome answers one message heard on a connection: the wake gate's answer,
// the chat it lands in, the agent that answers, and the reply. Rules:
// docs/domains/participation.md#wake-gate and docs/architecture/channels.md.
import { isCoreMainAgentId } from "@rome-os/app-runtime";
import type {
  AgentRunnerInterface,
  Attachment,
  ChatId,
  ChatRecord,
  ChatRepository,
  EnsureChannelChatInput,
  MessageAddressing,
  MessageReplyReference,
} from "@rome-os/app-runtime";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { sendRefusalOf } from "../../apps/actions/worker-protocol.js";
import { createLogger } from "../../logger.js";
import { GUARDIAN_PROFILE_PATH } from "../../profile-memory.js";
import type { WakeGateFor, WakeMessage } from "../../participation/wake-gate/index.js";

const log = createLogger("message-answer");

/** What answering a message needs from the rest of Rome. */
export interface AnswerDeps {
  agentRunner: AgentRunnerInterface;
  wakeGateFor: WakeGateFor;
  chats: ChatRepository;
  /** Sends `input` as `system:send_message` takes it, from the chat the
   *  message was said in. Throws what that action throws, a refused send
   *  included. */
  send(input: Record<string, unknown>): Promise<void>;
  resolveProfilePath(filePath: string): string;
}

/** One message heard on a connection, as the listener hands it on. */
export interface AnswerRequest {
  connectionId: string;
  /** The channel the message arrived on, such as `telegram`. */
  channel: string;
  /** The sender's id on the platform. */
  channelUserId: string;
  /** The chat the message was said in, as the connection names it. */
  threadId: string;
  /** The chat holding `threadId` when `threadId` is a platform thread. */
  parentThreadId?: string;
  threadName?: string;
  threadType: "private" | "group";
  displayName: string;
  text?: string;
  /** When the message was said. Absent, the chat stores the time it is stored. */
  timestamp?: Date;
  /** Attachments, with `localPath` set once their media is saved. */
  attachments?: readonly Attachment[];
  messageId: string;
  replyTo?: MessageReplyReference;
  /** The platform thread the message was said in, where `threadId` names its chat. */
  inThread?: string;
  addressing?: MessageAddressing;
  fromBot?: boolean;
  mentionsOthers?: boolean;
  /** The chat's own agent choice. It wins over `accountAgentName`. An
   *  explicit pin to main is `core:main`. */
  routedAgentName?: string;
  /** The agent of the account the message arrived on. It answers a chat with
   *  no agent choice of its own, and the chat never stores it. While that
   *  agent is not loaded, nothing answers. */
  accountAgentName?: string;
  /** Set when the message is already on record in its chat. */
  recordedMessageId?: string;
  /** Set when the caller asked the wake gate already. Absent, `answerMessage` asks it. */
  wake?: "wake";
}

/** What `answerMessage` did with the message. */
export type AnswerOutcome =
  /** The account's agent is not loaded, so nobody answers. */
  | { action: "silent" }
  /** A policy blocks the chat. */
  | { action: "blocked" }
  /** The chat holds this message already. */
  | { action: "duplicate"; messageId: string }
  /** The message stays on record and wakes nobody. */
  | { action: "ignored_by_reply_settings" }
  /** The agent ran and said nothing. */
  | { action: "no_response" }
  | { action: "sent"; response: string }
  /** Something failed. It is logged, and no reply went out. */
  | { action: "failed"; error: string };

type CollectedAgentResult =
  | { success: true; content: string; turnId?: string }
  | { success: false; error: string };

function readMarkdownContext(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const content = readFileSync(filePath, "utf-8").trim();
    return content || null;
  } catch {
    return null;
  }
}

/** `text` with a line naming each saved attachment's path, so the agent can open it. */
export function appendAttachmentPathsToPrompt(
  text: string,
  attachments: readonly Attachment[] | undefined,
): string {
  const savedAttachments = (attachments ?? []).filter(
    (attachment) =>
      typeof attachment.localPath === "string" && attachment.localPath.trim().length > 0,
  );

  if (savedAttachments.length === 0) return text.trim();

  const lines = savedAttachments.map((attachment, index) => {
    const name = attachment.fileName ? ` ${attachment.fileName}` : "";
    const caption = attachment.caption ? ` caption: ${attachment.caption}` : "";
    return `Attachment ${index + 1} (${attachment.type}${name}) path: ${attachment.localPath}${caption}`;
  });

  return [text.trim(), lines.join("\n")].filter(Boolean).join("\n\n").trim();
}

function trimmedReplyReference(
  value: MessageReplyReference | undefined,
): MessageReplyReference | undefined {
  if (!value?.messageId.trim()) return undefined;
  return {
    messageId: value.messageId.trim(),
    ...(value.content ? { content: value.content } : {}),
    ...(value.senderName?.trim() ? { senderName: value.senderName.trim() } : {}),
  };
}

/** The system-prompt suffix of a connection chat's session. */
export function buildMessageContext(ctx: { resolveProfilePath(filePath: string): string }): string {
  const readContext = (filePath: string) => {
    const resolved = isAbsolute(filePath) ? filePath : ctx.resolveProfilePath(filePath);
    return readMarkdownContext(resolved);
  };

  // Only the stable Guardian profile belongs in this suffix, so it stays in
  // the cacheable system prefix. Who sent each message reaches the agent on
  // the message itself: a group has many senders, and the suffix is fixed
  // when the session opens. The thread and project framing goes on the
  // session's first user message (`buildThreadContextBlock` in
  // agent/domain/prompt.ts), from the `threadContext` the run carries.
  return [
    "# Context",
    "",
    "## Guardian",
    "",
    readContext(GUARDIAN_PROFILE_PATH) ?? "Guardian profile unavailable.",
  ].join("\n");
}

async function collectAgentResult(
  runner: AgentRunnerInterface,
  params: Parameters<AgentRunnerInterface["run"]>[0],
  agentName: string,
): Promise<CollectedAgentResult> {
  let response = "";
  let lastError = "";
  let turnId: string | undefined;
  for await (const msg of runner.run(params)) {
    if (msg.type === "turn_start") {
      turnId = msg.turnId;
    }
    if (msg.type === "result") {
      response = msg.content;
    }
    if (msg.type === "error") lastError = msg.error;
  }
  if (!response && lastError) {
    log.warn("agent returned error instead of result", { agentName, error: lastError });
    return { success: false, error: lastError };
  }
  return { success: true, content: response, turnId };
}

/** Opens the chat for a connection's thread, or finds the one already open. */
function ensureChannelChat(
  repository: ChatRepository,
  input: EnsureChannelChatInput,
): Promise<ChatRecord> {
  return typeof repository.ensureChannelChat === "function"
    ? repository.ensureChannelChat(input)
    : repository.ensureChannelConversation(input);
}

/**
 * `requested` while it is loaded, or `fallback` when it is not. Main, in
 * either spelling, is always loaded and resolves to `main`. A failed check
 * honors `requested`.
 */
async function resolveAgent<F extends string | null>(
  deps: AnswerDeps,
  requested: string,
  fallback: F,
): Promise<string | F> {
  if (isCoreMainAgentId(requested)) return "main";
  try {
    if ((await deps.agentRunner.hasAgent?.(requested)) === false) {
      // Core already warns, once per channel, for an account's agent that is not
      // loaded, and falling back to main is routine after an app is removed.
      log.debug("agent is not loaded", { agent: requested, fallback });
      return fallback;
    }
  } catch (err) {
    log.warn("hasAgent check failed; honoring requested agent", {
      agent: requested,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return requested;
}

async function runTurnAndReply(
  deps: AnswerDeps,
  request: AnswerRequest & { text: string; replyTo: MessageReplyReference | undefined },
  contextSuffix: string,
  chatId: string,
  targetAgent: string,
): Promise<AnswerOutcome> {
  const { connectionId, channel, channelUserId, threadId, text, messageId } = request;

  log.info("running agent", {
    channel,
    channelUserId,
    agent: targetAgent,
  });

  const mainResult = await collectAgentResult(
    deps.agentRunner,
    {
      agentName: targetAgent,
      prompt: text,
      channelThreadKey: `${channel}:${threadId}`,
      romeSessionId: chatId,
      platformMessageId: messageId,
      replyTo: request.replyTo,
      ...(request.inThread ? { inThread: request.inThread as ChatId } : {}),
      threadContext: {
        connectionId,
        channel,
        threadId,
        parentThreadId: request.parentThreadId,
        romeSessionId: chatId,
        channelUserId,
        threadName: request.threadName,
        threadType: request.threadType,
      },
      contextSuffix,
    },
    targetAgent,
  );

  if (!mainResult.success) {
    return { action: "failed", error: mainResult.error };
  }

  const response = mainResult.content;

  if (!response) {
    log.info("agent returned no response", { channel, channelUserId });
    return { action: "no_response" };
  }

  await sendAnswer(deps, {
    channel,
    threadId,
    text: response,
    channelUserId,
    replyToMessageId: messageId,
    romeSessionId: chatId,
    ...(mainResult.turnId ? { turnId: mainResult.turnId } : {}),
    // The reply answers the turn that just ran, which the provider knows of.
    knownToProvider: true,
  });
  return { action: "sent", response };
}

/**
 * Answer `request`: ask the wake gate unless the caller did, keep the message
 * in its chat, and, when it wakes the agent, run the agent's turn and send its
 * reply. Never throws: a failure is logged and comes back as `failed`.
 */
export async function answerMessage(
  deps: AnswerDeps,
  request: AnswerRequest,
): Promise<AnswerOutcome> {
  const { connectionId, channel, channelUserId, threadId, threadName, threadType, displayName } =
    request;

  try {
    log.info("message received", { channel, channelUserId, displayName });

    const accountAgent = request.accountAgentName?.trim() || undefined;
    // The listener passes no agent it knows is not loaded, so a null here
    // means the account's agent was unloaded since, and the account is silent.
    const answeringAgent = accountAgent ? await resolveAgent(deps, accountAgent, null) : undefined;
    if (answeringAgent === null) {
      return { action: "silent" };
    }

    const wake =
      request.wake ??
      (await deps.wakeGateFor({ chat: { connectionId, chatId: threadId as ChatId } }))({
        connectionId,
        chatId: threadId,
        channel,
        place: threadType === "private" ? "direct" : "group",
        threadName,
        ...addressedBy(request),
      });

    if (wake === "block") {
      log.info("message blocked by policy", { channel, channelUserId });
      return { action: "blocked" };
    }

    const requestedAgent = request.routedAgentName?.trim() || "main";
    const initialAgent = await resolveAgent(deps, requestedAgent, "main");
    const chat = await ensureChannelChat(deps.chats, {
      channel,
      threadId,
      parentThreadId: request.parentThreadId || undefined,
      threadName,
      threadType,
      agentName: initialAgent,
    });
    // Root chats retain their persisted override, and native thread sessions
    // are refreshed from their parent's. A group's or channel's override wins
    // over the account's agent, which answers private chats and the rest, and
    // is never stored, so switching it takes effect on the next message.
    const storedAgent =
      chat.agentName && !isCoreMainAgentId(chat.agentName) ? chat.agentName : undefined;
    // The chat row stores main as null, so only the routing passed in tells a
    // group pinned to main apart from one with no choice.
    const pinnedMain =
      request.routedAgentName !== undefined && isCoreMainAgentId(request.routedAgentName.trim());
    const override =
      answeringAgent && threadType === "private" ? undefined : pinnedMain ? "main" : storedAgent;
    // An override whose app was removed falls back to the account's agent.
    const targetAgent = !override
      ? (answeringAgent ?? "main")
      : answeringAgent
        ? await resolveAgent(deps, override, answeringAgent)
        : override;
    const platformMessageId = request.messageId;
    if (!platformMessageId) {
      throw new Error("Inbound channel message is missing its platform message id");
    }
    const promptText = appendAttachmentPathsToPrompt(request.text ?? "", request.attachments);
    const messageContent = JSON.stringify([{ type: "text", content: promptText }]);
    const createdAt =
      request.timestamp && !Number.isNaN(request.timestamp.getTime())
        ? request.timestamp
        : undefined;
    const replyTo = trimmedReplyReference(request.replyTo);
    const replyToPlatformMessageId = replyTo?.messageId;
    // The message was put on record before it reached here, as said while the
    // agent was away. Waking the agent makes it the turn's prompt.
    const recorded = !!request.recordedMessageId;
    if (wake !== "wake") {
      const stored = recorded
        ? { inserted: true }
        : await deps.chats.addMessage({
            sessionId: chat.id,
            role: "notification",
            content: messageContent,
            platformMessageId,
            senderId: channelUserId,
            senderName: displayName,
            replyToPlatformMessageId,
            createdAt,
          });
      if (!stored.inserted) {
        return { action: "duplicate", messageId: platformMessageId };
      }
      log.info("message wakes nobody", {
        channel,
        channelUserId,
      });
      return { action: "ignored_by_reply_settings" };
    }

    const contextSuffix = buildMessageContext({ resolveProfilePath: deps.resolveProfilePath });

    if (recorded) {
      await deps.chats.promoteMessageToUser(chat.id, platformMessageId);
    }
    const stored = recorded
      ? { inserted: true }
      : await deps.chats.addMessage({
          sessionId: chat.id,
          role: "user",
          content: messageContent,
          platformMessageId,
          senderId: channelUserId,
          senderName: displayName,
          replyToPlatformMessageId,
          createdAt,
        });
    if (!stored.inserted) {
      return { action: "duplicate", messageId: platformMessageId };
    }

    log.info("routing message", {
      channel,
      channelUserId,
      wake,
    });

    return runTurnAndReply(
      deps,
      { ...request, text: promptText, replyTo },
      contextSuffix,
      chat.id,
      targetAgent,
    );
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    log.error("message answer failed", { channel, channelUserId, error: errorMsg });
    return { action: "failed", error: errorMsg };
  }
}

/** Send an answer that quotes the message it answers. Where the platform
 *  cannot quote, the send is refused, and the answer goes again without the
 *  quote: the quote is Rome's own choice, not the agent's words. */
export async function sendAnswer(
  deps: Pick<AnswerDeps, "send">,
  input: Record<string, unknown> & { replyToMessageId?: string },
): Promise<void> {
  try {
    await deps.send(input);
  } catch (err) {
    if (sendRefusalOf(err) !== "reply_unaddressable" || input.replyToMessageId === undefined) {
      throw err;
    }
    const { replyToMessageId: _quote, ...unquoted } = input;
    await deps.send(unquoted);
  }
}

/** How the message addressed Rome's account, as the connection reported it. */
function addressedBy(
  request: AnswerRequest,
): Pick<WakeMessage, "addressing" | "fromBot" | "mentionsOthers"> {
  return {
    ...(request.addressing ? { addressing: request.addressing } : {}),
    ...(request.fromBot ? { fromBot: true } : {}),
    ...(request.mentionsOthers ? { mentionsOthers: true } : {}),
  };
}
