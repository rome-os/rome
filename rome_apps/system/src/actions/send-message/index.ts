import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createAppLogger, getCurrentActionContext, isCoreMainAgentId } from "@rome-os/app-runtime";
import type {
  Access,
  Action,
  ActionConfig,
  ActionResult,
  ChatId,
  ChatRecord,
  ChatRepository,
  EnsureChannelChatInput,
  ChannelSummary,
  ChannelsService,
  PreviewPayload,
} from "@rome-os/app-runtime";
import { type AccountSelector, addressOf, romeAccountNamed } from "../rome-account.js";
import type { SendMessageInput, SendMessageChatInput, SendMessageEmailInput } from "./types.js";
export type { SendMessageInput, SendMessageOutput } from "./types.js";

const log = createAppLogger("send-message");

// Adapter names are internal ids; the preview card shows a human label instead.
// Unknown channels fall back to the raw name rather than failing — a preview is
// advisory, never a gate.
const CHANNEL_LABELS: Record<string, string> = {
  telegram: "Telegram",
  telegram_user: "Telegram",
  whatsapp: "WhatsApp",
  discord: "Discord",
  webchat: "Web chat",
  email: "Rome Email",
  agents: "Agents",
};

/** Core's agent-name lookup, handed to the system app alone. Declared here
 *  because an app cannot import core, and a worker receives a proxy. */
export interface AgentNamesService {
  resolve(
    name: string,
  ): Promise<
    | { status: "found"; agentId: string }
    | { status: "ambiguous"; matches: { label: string; agentId: string }[] }
    | { status: "none" }
    | { status: "not_connected" }
  >;
}

interface SendMessageRuntimeDeps {
  access?: Access;
  chats?: ChatRepository;
  agentNames?: AgentNamesService;
}

function outboundContent(input: SendMessageInput): string {
  const parts = input.parts?.length
    ? [...input.parts]
    : input.text
      ? [{ type: "text" as const, content: input.text }]
      : [];
  for (const attachment of input.attachments ?? []) {
    const label = attachment.caption
      ? `${attachment.caption}: ${attachment.source}`
      : attachment.source;
    parts.push({ type: "text", content: `[${attachment.type}] ${label}` });
  }
  return JSON.stringify(parts);
}

/** Opens the chat for a channel thread, or finds the one already open. A host
 *  that predates the chat names offers only `ensureChannelConversation`. */
function ensureChannelChat(
  repository: ChatRepository,
  input: EnsureChannelChatInput,
): Promise<ChatRecord> {
  return typeof repository.ensureChannelChat === "function"
    ? repository.ensureChannelChat(input)
    : repository.ensureChannelConversation(input);
}

/**
 * Say `input` at `threadId` through Chats, as the session it belongs to: the
 * one the caller names, the run's own when it sends where the run was asked,
 * else main's at that address, opened when Rome holds none. The account's
 * chat adapter sends it and Chats records it once.
 */
async function sendThroughChats(
  chats: ChatRepository,
  send: NonNullable<ChatRepository["send"]>,
  input: SendMessageInput,
  threadId: string,
): Promise<{ messageId?: string }> {
  const current = getCurrentActionContext();
  const sameAmbientConversation =
    current?.channelContext?.channel === input.channel &&
    current.channelContext.threadId === threadId;
  const sessionId =
    input.romeSessionId ??
    (sameAmbientConversation ? current?.channelContext?.romeSessionId : undefined) ??
    (
      await ensureChannelChat(chats, {
        channel: input.channel,
        threadId,
        // A send must not bind an unclaimed conversation to whichever
        // background agent happened to send first.
        agentName: "main",
        threadType: "private",
      })
    ).id;
  const turnId = input.turnId ?? current?.turnId;
  return send({
    sessionId,
    channel: input.channel,
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.parts?.length ? { parts: [...input.parts] } : {}),
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    content: outboundContent(input),
    ...(input.replyToMessageId ? { replyToPlatformMessageId: input.replyToMessageId } : {}),
    ...(turnId ? { turnId } : {}),
    knownToProvider:
      input.knownToProvider ??
      Boolean(input.turnId || (sameAmbientConversation && current?.turnId)),
  });
}

/**
 * Send email `input` through Chats. A reply, on its thread or to a message,
 * goes as the session the caller names, or the run's own when it answers where
 * the run was asked, else as main's there. A reply to a message on the
 * account the run answers on is taken to be on the run's thread. An email that names neither starts
 * a new thread to its recipients, as no session's.
 */
async function emailThroughChats(
  sendEmail: NonNullable<ChatRepository["sendEmail"]>,
  input: SendMessageInput,
  email: Parameters<NonNullable<ChatRepository["sendEmail"]>>[0]["email"],
): Promise<{ messageId: string | null; threadId: string }> {
  const current = getCurrentActionContext();
  // Where the run was asked, when it was asked on this account.
  const asked =
    current?.channelContext?.channel === input.channel ? current.channelContext : undefined;
  // A reply named by its message alone, and by no session, sent while the run
  // answers an email on this account, answers on the run's thread. The host
  // refuses it, and sends nothing, when the message is in another thread.
  const threadId =
    input.threadId ??
    (email.inReplyToMessageId && !input.romeSessionId ? asked?.threadId : undefined);
  const reply = !!threadId || !!email.inReplyToMessageId;
  // The email answers where the run was asked when it names that thread, or,
  // naming none, the run's own session.
  const sameAmbientConversation =
    !!asked &&
    (threadId
      ? threadId === asked.threadId
      : !!input.romeSessionId && input.romeSessionId === asked.romeSessionId);
  // A session names a thread already, so a new email must not carry one.
  const sessionId = reply
    ? (input.romeSessionId ??
      (sameAmbientConversation ? current?.channelContext?.romeSessionId : undefined))
    : undefined;
  const turnId = input.turnId ?? current?.turnId;
  return sendEmail({
    channel: input.channel,
    ...(threadId ? { threadId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.parts?.length ? { parts: [...input.parts] } : {}),
    content: outboundContent(input),
    email,
    ...(turnId ? { turnId } : {}),
    // A new thread's first email answers no turn the provider knows.
    knownToProvider:
      reply &&
      (input.knownToProvider ??
        Boolean(input.turnId || (sameAmbientConversation && current?.turnId))),
  });
}

function readEnvPath(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "undefined" || trimmed === "null") return undefined;
  return trimmed;
}

function getProfileDir(): string {
  return join(homedir(), ".rome", process.env.ROME_PROFILE || "default");
}

function getAllowedAttachmentRoots(): string[] {
  const projectsRoot =
    readEnvPath("ROME_PROJECTS_ROOT") ??
    readEnvPath("ROME_WEBCHAT_PROJECTS_ROOT") ??
    join(getProfileDir(), "projects");

  return [
    projectsRoot,
    join(getProfileDir(), "memory", "channel-attachments"),
    // Files the guardian uploaded in chat (core's asset store).
    join(getProfileDir(), "assets"),
  ];
}

function isPathInside(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!!path && !path.startsWith("..") && !isAbsolute(path));
}

async function validateAttachmentSource(source: string): Promise<string> {
  if (!source.trim()) {
    throw new Error("Attachment source is required");
  }
  if (!isAbsolute(source)) {
    throw new Error("Attachment source must be an absolute local path");
  }

  let sourceRealPath: string;
  try {
    sourceRealPath = await realpath(source);
    const sourceStat = await stat(sourceRealPath);
    if (!sourceStat.isFile()) {
      throw new Error("not a file");
    }
  } catch {
    throw new Error("Attachment source must reference an existing local file");
  }
  const allowedRoots = await Promise.all(
    getAllowedAttachmentRoots().map(async (root) => {
      try {
        return await realpath(resolve(root));
      } catch {
        return null;
      }
    }),
  );

  if (!allowedRoots.some((root) => root && isPathInside(root, sourceRealPath))) {
    throw new Error(
      "Attachment source must be under a Rome project workspace, chat upload or channel attachment directory",
    );
  }

  return sourceRealPath;
}

async function validateAttachmentSources(input: SendMessageInput): Promise<SendMessageInput> {
  if (!input.attachments?.length) return input;

  const attachments = await Promise.all(
    input.attachments.map(async (attachment) => ({
      ...attachment,
      source: await validateAttachmentSource(attachment.source),
    })),
  );

  return { ...input, attachments };
}

/** The guardian's address on the platform of the account it sends from: the
 *  newest of their accounts there. An account of their own that Rome is
 *  connected to, such as a WhatsApp number, writes to none of the others Rome
 *  is connected to. Any other, such as a bot, counts only the first of those,
 *  so connecting a second one does not move its messages there. */
async function resolveGuardianThreadId(
  channels: ChannelsService,
  { name: channel, account: from }: ChannelSummary,
  platform: string,
  deps: SendMessageRuntimeDeps,
): Promise<string> {
  if (!deps.access) {
    throw new Error(`Channel "${channel}" recipient "guardian" requires the host's access port`);
  }
  const accounts = await deps.access.guardianAccounts();
  const there = accounts.filter((candidate) => candidate.platform === platform);
  let account = there.at(0);
  if (there.length > 1) {
    const connected = new Set(
      (await channels.list()).flatMap((summary) =>
        summary.platform === platform && summary.account ? summary.account.id : [],
      ),
    );
    const fromOwn = there.some(({ id }) => id === from?.id);
    const first = there.filter(({ id }) => connected.has(id)).at(-1);
    const kept = fromOwn ? from : first;
    account = there.find(({ id }) => id === kept?.id || !connected.has(id));
  }
  if (!account) throw new Error(`The guardian has no account on channel "${channel}"`);
  return account.id;
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An agent's id from its name, for `to` on `agents`. Cloud lists the
 * guardian's agents and linked accounts' agents, so only Rome's main agent
 * looks a name up there; any other caller passes the id. A name two agents
 * share is refused with each one's label and id rather than guessed between.
 */
async function resolveAgentThreadId(name: string, deps: SendMessageRuntimeDeps): Promise<string> {
  const wanted = name.trim();
  if (ID.test(wanted)) return wanted.toLowerCase();
  const context = getCurrentActionContext();
  // `main` is a name only core may define, so an installed app's agent cannot
  // take it; an app calling through runAction is refused the same way.
  const fromApp = !!context?.callerAppId && context.callerAppId !== "system";
  if (fromApp || !context?.agentName || !isCoreMainAgentId(context.agentName)) {
    throw new Error("Only Rome's main agent sends to an agent by name; pass its id as `threadId`");
  }
  if (!deps.agentNames) {
    throw new Error(
      "Sending to an agent by name is not available in this Rome; pass its id as `threadId`",
    );
  }
  const found = await deps.agentNames.resolve(wanted);
  switch (found.status) {
    case "found":
      return found.agentId;
    case "not_connected":
      throw new Error('Channel "agents" is not connected');
    case "none":
      throw new Error(`No agent named "${wanted}"`);
    case "ambiguous": {
      const options = found.matches
        .map((match) => `"${match.label}" (threadId ${match.agentId})`)
        .join(", ");
      // Two agents of one account can share a whole label, which then names
      // neither, so only distinct labels are offered as a way to pick.
      const labels = new Set(found.matches.map((match) => match.label.toLowerCase()));
      const retry =
        labels.size === found.matches.length
          ? "Send again with the full name as `to` or the id as `threadId`."
          : "Send again with the id as `threadId`.";
      throw new Error(`"${wanted}" does not name one of your agents: ${options}. ${retry}`);
    }
  }
}

/** The agent a send on "agents" names in `to`, read the same way for the
 *  send and for its approval card, so the card never shows less than the
 *  send acts on. "guardian" keeps its alias meaning. The card shows the name
 *  as given: a bare name reaches only the guardian's own agent, and another
 *  account's agent is named by its whole label, such as `Atlas (@ouou's dot)`. */
function agentRecipient(channel: unknown, to: unknown): string | undefined {
  if (channel !== "agents" || typeof to !== "string") return undefined;
  const name = to.trim();
  return name && name !== "guardian" ? name : undefined;
}

async function resolveChatThreadId(
  channels: ChannelsService,
  chat: SendMessageChatInput,
  target: ChannelSummary,
  platform: string,
  deps: SendMessageRuntimeDeps,
): Promise<string> {
  const agent = agentRecipient(chat.channel, chat.to);
  if (agent) return resolveAgentThreadId(agent, deps);
  // Trimmed as `agentRecipient` trims, so the alias reads the same here.
  const to = typeof chat.to === "string" ? chat.to.trim() : chat.to;
  if (to !== undefined && to !== "guardian") {
    throw new Error(
      chat.channel === "agents"
        ? 'Channel "agents" takes an agent\'s name or "guardian" as `to`, or an agent\'s id as `threadId`'
        : `Channel "${chat.channel}" only supports to: "guardian"; use threadId for explicit recipients`,
    );
  }
  if (to === "guardian") return resolveGuardianThreadId(channels, target, platform, deps);
  if (chat.threadId) return chat.threadId;
  throw new Error(`Channel "${chat.channel}" requires a threadId or to: "guardian"`);
}

/**
 * The account to send as: the channel `channel` names, as the channel a
 * message arrived on spells it, or Rome's one account on `platform`, such as
 * `email` or `whatsapp`.
 *
 * An account no Connection can send as is refused before anything else is
 * checked, so an unconfigured channel is not reported as a bad attachment or a
 * guardian with no account there. The text is the one the channels service rejects
 * with.
 */
async function sendableAccount(
  channels: ChannelsService,
  selector: AccountSelector,
): Promise<ChannelSummary> {
  const target = await romeAccountNamed(channels, selector);
  if (!target?.sendable) {
    throw new Error(`No Talk connection registered for "${selector.channel ?? selector.platform}"`);
  }
  return target;
}

/** The account a message goes out from, as its approval card names it: the
 *  service, and the account too where Rome has several there. */
async function sendingAs(
  channels: ChannelsService,
  { channel, platform }: AccountSelector,
): Promise<string> {
  const named = channel ?? platform ?? "";
  // The card still shows when the accounts cannot be read.
  const summaries = await channels.list().catch(() => []);
  const target = summaries.find((summary) => summary.name === channel);
  const several =
    summaries.filter(
      (summary) => summary.sendable && summary.platform && summary.platform === target?.platform,
    ).length > 1;
  if (several && target?.shownAs) {
    const { service, account } = target.shownAs;
    return account ? `${service} · ${account}` : service;
  }
  // An account's channel can be an id, which says nothing to a person.
  const label = (name: string) => CHANNEL_LABELS[name];
  if (!target || !ID.test(named)) return label(named) ?? named;
  const { platform: on = named, shownAs } = target;
  return label(on) ?? shownAs?.service ?? on;
}

/** What `system:send_message` takes: a message naming the account to send as by its
 *  channel, or by its platform in place of one. */
export type SendMessageRequest = SendMessageInput extends infer Input
  ? Input extends SendMessageInput
    ? Omit<Input, "channel"> & AccountSelector
    : never
  : never;

export async function executeSendMessage(
  channels: ChannelsService,
  requested: SendMessageRequest,
  deps: SendMessageRuntimeDeps = {},
): Promise<ActionResult> {
  const target = await sendableAccount(channels, requested);
  // Everything after names the account's channel, which People's links and
  // the chat records spell.
  const { platform: _platform, ...rest } = requested;
  const input = { ...rest, channel: target.name } as SendMessageInput;
  const { channel, text, attachments, turnId, parts } = input;
  const platform = target.platform ?? channel;
  const account = addressOf(target);
  const hasAttachments = !!attachments && attachments.length > 0;
  const hasParts = !!parts && parts.length > 0;

  // The mail transport carries no attachments. Fail before validating sources
  // that email could never deliver. The adapter rejects them too.
  if (platform === "email" && hasAttachments) {
    throw new Error(
      "Email attachments are not supported by the mail transport. No email was sent.",
    );
  }

  const safeInput = await validateAttachmentSources(input);

  if (platform === "email") {
    const email = input as SendMessageEmailInput;
    const hasHtml = !!email.html?.trim();
    const hasText =
      text !== undefined
        ? !!text.trim()
        : !!parts?.some((part) => part.type === "text" && part.content.trim());
    if (!hasText && !hasHtml) {
      throw new Error("Email requires non-empty `text` or `html`");
    }
    // Reply on a thread, or start a new email to `to` — one must be present.
    const replyTarget = email.replyToMessageId;
    if (!email.threadId && !replyTarget && !email.to) {
      throw new Error("Email needs a `threadId`/`replyToMessageId` to reply, or a `to` recipient");
    }

    // The host sends the email through the account's chat adapter and puts
    // it on record once. A host that cannot record it gets no email to send.
    const sendEmail = deps.chats?.sendEmail?.bind(deps.chats);
    if (!sendEmail) {
      throw new Error(`This host cannot record an email sent as "${channel}". No email was sent.`);
    }
    log.info("sending email", {
      threadId: email.threadId ?? null,
      reply: !!(email.threadId || replyTarget),
    });
    const sent = await emailThroughChats(sendEmail, safeInput, {
      ...(email.to !== undefined ? { to: email.to } : {}),
      ...(email.cc !== undefined ? { cc: email.cc } : {}),
      ...(email.bcc !== undefined ? { bcc: email.bcc } : {}),
      ...(email.subject !== undefined ? { subject: email.subject } : {}),
      ...(email.html !== undefined ? { html: email.html } : {}),
      ...(replyTarget !== undefined ? { inReplyToMessageId: replyTarget } : {}),
    });
    return { status: "ok", data: { messageId: sent.messageId, threadId: sent.threadId } };
  }

  const chat = input as SendMessageChatInput;
  if (!text && !hasAttachments && !hasParts) {
    throw new Error("At least one of `text`, `attachments`, or `parts` must be provided");
  }
  const threadId = await resolveChatThreadId(channels, chat, target, platform, deps);
  const channelUserId = chat.channelUserId ?? threadId;

  log.info("sending message", {
    channel,
    threadId,
    channelUserId,
    attachmentCount: attachments?.length ?? 0,
  });
  // The dashboard writes its own messages, so a send there goes straight to
  // its channel. Every other send goes through the session's chat adapter,
  // which sends it and records it as one step. A host that cannot record it
  // gets no message to send.
  if (channel === "webchat") {
    const delivery = await channels.send(account, threadId as ChatId, {
      text,
      parts,
      attachments: safeInput.attachments,
      replyToMessageId: chat.replyToMessageId,
      turnId,
    });
    return delivery.messageId
      ? { status: "ok", data: { messageId: delivery.messageId } }
      : { status: "ok" };
  }
  const send = deps.chats?.send?.bind(deps.chats);
  if (!send || !deps.chats) {
    throw new Error(`This host cannot record a message sent as "${channel}". No message was sent.`);
  }
  const said = await sendThroughChats(deps.chats, send, safeInput, threadId);
  return said.messageId ? { status: "ok", data: { messageId: said.messageId } } : { status: "ok" };
}

/**
 * Creates the send_message action for use in the registry.
 */
export function createSendMessageAction(
  config: ActionConfig,
  channels: ChannelsService,
  deps: SendMessageRuntimeDeps = {},
): Action {
  return {
    config,
    inputSchema: {
      properties: {
        channel: {
          type: "string",
          "x-channel-of": "platform",
          description:
            'The account to send as, by the channel a message arrived on, such as "webchat", "email", "agents", or a Telegram, Discord or Feishu account\'s id. Give this or `platform`. "agents" messages an agent on Rome Cloud, such as a dot, in this account or a linked one: pass its id (a UUID, the threadId its messages arrive on) as `threadId`, or, from the main agent, its name as `to`.',
        },
        platform: {
          type: "string",
          description:
            'In place of `channel`: send as Rome\'s account on this platform, such as "email" or "whatsapp". Refused where Rome holds several accounts there, and the error names their channels.',
        },
        threadId: {
          type: "string",
          description:
            'The thread/chat ID to send to. Required for chat channels unless using `to: "guardian"`. For email, pass it to reply on an existing thread; omit it (and set `to`) to start a new email.',
        },
        text: {
          type: "string",
          description:
            "The message text to send (supports markdown). Email requires text or html. Other channels may send attachments without text.",
        },
        channelUserId: {
          type: "string",
          description: "The recipient user ID. Defaults to threadId if not provided.",
        },
        replyToMessageId: {
          type: "string",
          description:
            "Optional message ID to reply to. For email, use a provider message ID from a received or sent email. It keeps the reply on-thread and bypasses thread lookup.",
        },
        to: {
          type: ["string", "array"],
          items: { type: "string" },
          description:
            'Recipient alias/address. For chat channels, the literal "guardian" resolves to the guardian\'s account on that channel, and on "agents" the main agent can give an agent\'s name, which resolves to its id. For email, pass recipient address(es); the literal "guardian" resolves to the guardian\'s address. Omit when replying on a thread.',
        },
        subject: {
          type: "string",
          description: "Email only — subject line for a new email. Ignored for on-thread replies.",
        },
        cc: {
          type: "array",
          items: { type: "string" },
          description: "Email only — CC recipient addresses.",
        },
        bcc: {
          type: "array",
          items: { type: "string" },
          description: "Email only — BCC recipient addresses.",
        },
        html: {
          type: "string",
          description:
            "Email only — a raw HTML body (e.g. a generated report). Sanitized before sending. When omitted, `text` (markdown) is rendered to HTML automatically.",
        },
        attachments: {
          type: "array",
          description:
            "Optional file attachments to send. Email does not support attachments and rejects the entire send when they are provided. Sources must be absolute paths under a Rome project workspace or channel attachment directory.",
          items: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: ["image", "video", "audio", "document"],
                description: "Attachment media type.",
              },
              source: {
                type: "string",
                description:
                  "Absolute local file path under a Rome project workspace or channel attachment directory.",
              },
              caption: {
                type: "string",
                description: "Optional caption.",
              },
            },
            required: ["type", "source"],
          },
        },
      },
      required: [],
    },
    execute: async (input: Record<string, unknown>): Promise<ActionResult> =>
      executeSendMessage(channels, input as unknown as SendMessageRequest, deps),
    // Ground-truth render of the bound call. It surfaces the message body and
    // the account it goes out from — the decision-relevant facts — but
    // deliberately omits the raw threadId/channelUserId recipient, which would
    // need a lookup to humanize and must never reach the UI as an internal id.
    async preview(args: Record<string, unknown>): Promise<PreviewPayload> {
      const input = args as Partial<SendMessageInput> & AccountSelector;
      const channel = typeof input.channel === "string" ? input.channel : undefined;
      // A platform names where the message goes as plainly as a channel does.
      const platform = typeof input.platform === "string" ? input.platform : undefined;
      const destination = channel ?? platform;
      // An agent's name given as `to` is already readable, so the card names
      // the agent. An id stays off the card, as every recipient id does.
      const recipient = agentRecipient(destination, input.to);
      const agentName = recipient && !ID.test(recipient) ? recipient : undefined;
      const fields = [
        ...(destination
          ? [{ label: "Channel", value: await sendingAs(channels, { channel, platform }) }]
          : []),
        ...(agentName ? [{ label: "To", value: agentName }] : []),
      ];
      return {
        kind: "generic",
        title: "Send a message",
        summary: typeof input.text === "string" && input.text ? input.text : "(no message text)",
        ...(fields.length > 0 ? { fields } : {}),
      };
    },
  };
}

export function createAction(
  config: ActionConfig,
  deps: { channelsService: ChannelsService } & SendMessageRuntimeDeps & {
      appContext?: {
        access?: Access;
        repositories?: { chats?: ChatRepository; conversations?: ChatRepository };
      };
    },
): Action {
  return createSendMessageAction(config, deps.channelsService, {
    agentNames: deps.agentNames,
    access: deps.appContext?.access,
    chats:
      deps.chats ??
      deps.appContext?.repositories?.chats ??
      deps.appContext?.repositories?.conversations,
  });
}
