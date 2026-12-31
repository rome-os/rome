// Agents connection: messages between this Rome and other agents on Rome
// Cloud, such as ChatGPT dots (amantru/rome-cloud#137), in this Rome's own
// account or in an account linked to it.
//
// Rome Cloud stores each message for this instance's agent until the
// instance acknowledges it, so the client polls and acknowledges after
// delivering. The instance token is the credential and lives outside the
// grant; the grant only records the agent Cloud assigned. A sender is
// never mapped to a person here. This connection hands on Cloud's statement
// that a sender is in this Rome's own account, and the guardian is given that
// account when its message is admitted
// (access/application/own-agent-account.ts); any other sender belongs to
// nobody, and the guardian decides whether Rome may answer it. Every agent is
// addressed by its agent id, so a rename or a reused name never moves a
// conversation or an account. Cloud refuses a send to an agent no link allows as `not_reachable`.

import { Effect } from "effect";
import { type ChatId, SendRefused } from "@rome-os/app-runtime";
import { saveIncomingAttachmentPayloads } from "../../inbound/attachment-files.js";
import type * as connections from "../../messaging/message.js";
import { messageAsText, refuseUnshownParts } from "../../outbound/send-refusals.js";
import { z } from "zod";
import {
  type AgentMessageEnvelope,
  type AgentMessagingClient,
  AgentMessagingError,
  agentLabel,
  createRomeCloudAgentsClient,
  isAgentId,
  isNotReachable,
} from "./rome-cloud-agents.js";
import { createLogger } from "../../../logger.js";
import { CredentialRejected, Disconnected } from "../../errors.js";
import { catchFailure } from "../../catch-failure.js";
import {
  type MessagingFeatures,
  messagingAdapter,
  type ReceiveFault,
} from "../../messaging/adapter.js";
import { promised } from "../../promised.js";
import { guardianOnly } from "../../schemes.js";
import { throughRomeCloud } from "../../setup/through-rome-cloud.js";
import type { SetupFn } from "../../setup/types.js";
import type {
  AuthScheme,
  ConnectionDescriptor,
  Credential,
  ProfileDisplay,
  ProfileRecord,
} from "../../types.js";
import { SESSION_RESET_ONLY_CHAT_RULES } from "@rome/api-types/chat-rules";

const log = createLogger("agents-channel");

export const AGENTS_KIND = "agents";
const POLL_INTERVAL_MS = 10_000;
const MAX_BACKOFF_MS = 5 * 60_000;
/** Cloud returns at most this many messages per poll; a full page polls again at once. */
const POLL_PAGE_SIZE = 50;

export const agentsGrantProfileSchema = z
  .object({ agentId: z.string().min(1), name: z.string().min(1) })
  .strict();

/** A grant made before Cloud keyed agents by id records only a name, under
 *  `name` or `endpoint`. It shows that name rather than failing the
 *  Connections page, until the guardian connects Agents again. */
function earlierGrantName(record: ProfileRecord): string | undefined {
  const name = record.name ?? record.endpoint;
  return typeof name === "string" ? name : undefined;
}

export function reviveAgentsProfile(record: ProfileRecord): ProfileDisplay {
  const parsed = agentsGrantProfileSchema.safeParse(record);
  return Object.freeze({
    displayName: undefined,
    handle: parsed.success ? parsed.data.name : earlierGrantName(record),
    email: undefined,
    avatarUrl: undefined,
  });
}

/**
 * The sender's agent id when Rome Cloud says the agent is in this Rome's own
 * Rome Cloud account, else null. Reads the envelope a message heard here
 * carries, and decides nothing about whom the account belongs to.
 */
export function ownAccountAgentOf(message: { senderId: string; raw?: unknown }): string | null {
  const from = (message.raw as Partial<AgentMessageEnvelope> | undefined)?.from;
  return from?.sameAccount === true && from.agentId === message.senderId ? from.agentId : null;
}

/**
 * An agent message as a Connections message. The sender's agent id is the
 * conversation. Null for a sender Cloud has since removed, which nothing can
 * answer.
 */
export function toAgentInboundMessage(message: AgentMessageEnvelope): connections.Message | null {
  const sender = message.from.agentId;
  if (!sender) return null;
  return {
    id: message.messageId,
    where: { chatId: sender as ChatId, kind: "direct" },
    sender: { accountId: sender, name: agentLabel(message.from) },
    content: {
      text: message.text,
      attachments: hasData(message) ? [{ type: "document", mimeType: JSON_MIME }] : [],
    },
    receivedBy: message.to.agentId,
    ...(message.inReplyTo ? { replyTo: { messageId: message.inReplyTo } } : {}),
    saidAt: new Date(message.sentAt),
    raw: message,
  };
}

const JSON_MIME = "application/json";

/** Whether the message carries data beside its text. */
function hasData(message: AgentMessageEnvelope): boolean {
  return message.data !== null && Object.keys(message.data).length > 0;
}

/** Saves a message's data as the JSON file its attachment names. */
const attachments: MessagingFeatures["attachments"] = {
  save: (message) =>
    promised(async () => {
      const envelope = message.raw as AgentMessageEnvelope | undefined;
      const attachment = message.attachments.find((each) => each.mimeType === JSON_MIME);
      if (!envelope || !attachment || !hasData(envelope)) return message.attachments;
      return saveIncomingAttachmentPayloads(message, [
        { attachment, data: Buffer.from(JSON.stringify(envelope.data, null, 2)) },
      ]);
    }),
};

/** Whether Cloud refused the instance token itself, which no retry fixes: the
 *  token is unknown or revoked, or this Rome is no longer linked. */
function isRejectedToken(err: unknown): boolean {
  if (!(err instanceof AgentMessagingError)) return false;
  return err.status === 401 || err.status === 403 || err.code === "no_token";
}

/** Whether Cloud refuses the instance token for the agents list too. A probe
 *  that fails for any other reason says nothing about the token. */
const tokenRefused = (client: AgentMessagingClient): Effect.Effect<boolean> =>
  promised(() => client.agents()).pipe(
    Effect.as(false),
    Effect.catch((error) => Effect.succeed(isRejectedToken(error))),
  );

/** Whether the sender is a live agent id, or null for a removed agent. */
function hasContractSender(message: AgentMessageEnvelope): boolean {
  const agentId = message.from?.agentId;
  return agentId === null || (typeof agentId === "string" && isAgentId(agentId));
}

export function makeAgentsSetup(client: AgentMessagingClient): SetupFn {
  return Effect.fnUntraced(function* (interact, ctx) {
    interact.show({
      title: "Connecting to Rome Cloud",
      body: ["Registering this Rome with Rome Cloud…"],
      progress: true,
    });
    const { self } = yield* ctx.step(
      "register",
      promised(() => client.agents()),
    );
    const profile = agentsGrantProfileSchema.parse({
      agentId: self.agentId,
      name: self.name,
    });
    return {
      credential: { material: {}, expiresAt: "never" },
      profile,
      summary: {
        title: "Agents connected",
        body: [
          `Agents in your Rome Cloud account can message this Rome as ${self.name}.`,
          "To add a dot, connect ChatGPT under Settings → Agents in Rome Cloud, then tell it to connect to Rome.",
        ],
      },
    };
  });
}

function agentsScheme(client: AgentMessagingClient): AuthScheme {
  return {
    // The instance token is the real credential and Cloud renews nothing here.
    // A token Cloud still refuses needs the guardian, so renewal only confirms
    // it works; returning it unchanged would rebuild a client that faults again.
    renew: (cred) =>
      promised(() => client.agents()).pipe(
        Effect.as(cred),
        Effect.catch((error) =>
          isRejectedToken(error) ? guardianOnly(cred) : Effect.succeed(cred),
        ),
      ),
    setup: throughRomeCloud(makeAgentsSetup(client)),
  };
}

/** Takes one page of the messages Cloud holds, delivers and acknowledges them,
 *  and gives how many there were. */
const takeMessages = Effect.fnUntraced(function* (
  client: AgentMessagingClient,
  deliver: (msg: connections.Message) => void,
): Effect.fn.Return<number, Error> {
  const { messages } = yield* promised(() => client.poll());
  // A sender without an `agentId` in Cloud's spelling is a Cloud on
  // another contract, not a removed agent: Rome could neither answer nor
  // place it. Acknowledging would lose the messages, so Cloud keeps them
  // and the connection reports itself broken.
  if (messages.some((message) => !hasContractSender(message))) {
    const error = new AgentMessagingError(
      "Rome Cloud sent messages whose sender has no agentId this Rome can read.",
      undefined,
      "unexpected_shape",
    );
    log.error("Agent messages arrived in a shape this Rome does not read", {
      error: error.message,
    });
    return yield* Effect.fail(new Disconnected(error));
  }
  for (const message of messages) {
    const inbound = toAgentInboundMessage(message);
    if (inbound) {
      deliver(inbound);
    } else {
      log.warn("Dropped an agent message from an agent Cloud has removed", {
        messageId: message.messageId,
      });
    }
  }
  // Delivery is at most once, as for every channel; a repeat after a
  // failed acknowledgement keeps its messageId and Rome drops it.
  yield* promised(() => client.acknowledge(messages.map((message) => message.messageId)));
  return messages.length;
});

/** Takes messages until Cloud refuses the token or speaks another contract.
 *  Any other failure is retried, each time after a longer wait. */
const poll = Effect.fnUntraced(function* (
  client: AgentMessagingClient,
  deliver: (msg: connections.Message) => void,
): Effect.fn.Return<never, ReceiveFault> {
  let failures = 0;
  while (true) {
    const waitMs = yield* takeMessages(client, deliver).pipe(
      Effect.map((taken) => {
        failures = 0;
        return taken >= POLL_PAGE_SIZE ? 0 : POLL_INTERVAL_MS;
      }),
      catchFailure((error) =>
        Effect.gen(function* () {
          if (error instanceof Disconnected) return yield* Effect.fail(error);
          // Only a token Cloud refuses everywhere is rejected. One the agents
          // list still takes is refused by the message endpoint alone, which
          // renewing cannot change, so it is retried like any failure.
          if (isRejectedToken(error) && (yield* tokenRefused(client))) {
            return yield* Effect.fail(new CredentialRejected({ grant: "cloud", cause: error }));
          }
          failures++;
          const retryInMs = Math.min(POLL_INTERVAL_MS * 2 ** failures, MAX_BACKOFF_MS);
          log.warn("Agent message poll failed", {
            error: error instanceof Error ? error.message : String(error),
            retryInMs,
          });
          return retryInMs;
        }),
      ),
    );
    yield* Effect.sleep(waitMs);
  }
});

export const agentsMessagingAdapter = (client: AgentMessagingClient) =>
  messagingAdapter({
    whose: "rome",
    // Today's behaviour, stated: chats wake on every message the platform
    // delivers, and only the session reset is the guardian's to set.
    chatRules: SESSION_RESET_ONLY_CHAT_RULES,
    features: ["attachments", "directChats"],
    createClient: () => ({
      attachments,
      // An agent's id is both how Cloud reaches it and the conversation
      // its messages arrive in, so Rome can write to a dot first as well as answer
      // one. An address that is not an agent id, such as
      // a link left from before agent ids, offers nothing to write to.
      directChats: {
        find: (channelUserId) => {
          const address = channelUserId.trim();
          return Effect.succeed(isAgentId(address) ? (address as ChatId) : null);
        },
      },
      receive: (deliver) => poll(client, deliver),
      send: (chatId, msg) =>
        promised(async () => {
          // Cloud carries text and data only. Refusing here keeps a partial send
          // from being reported, and recorded, as if the files went too.
          if (msg.attachments?.length) {
            throw new SendRefused(
              "attachment_unsupported",
              "Agent messages carry text only; send the files another way.",
            );
          }
          refuseUnshownParts("agents", msg);
          if (!isAgentId(chatId)) {
            throw new Error("Address an agent by its agent id (a UUID), not its name.");
          }
          const text = messageAsText(msg);
          if (!text.trim()) throw new SendRefused("empty", "An agent message needs text.");
          try {
            const sent = await client.send({
              to: chatId,
              text,
              ...(msg.replyToMessageId ? { inReplyTo: msg.replyToMessageId } : {}),
            });
            return { chatId, messageId: sent.messageId };
          } catch (err) {
            if (!isNotReachable(err)) throw err;
            throw new Error(
              "Rome Cloud can't deliver to this agent. It may no longer exist, or no link between your accounts lets this Rome reach it.",
              { cause: err },
            );
          }
        }),
    }),
  });

export function makeAgentsDescriptor(
  client: AgentMessagingClient = createRomeCloudAgentsClient(),
): ConnectionDescriptor {
  return {
    connectionKind: AGENTS_KIND,
    needsRomeCloud: true,
    romesOwnAccount: true,
    label: "Agents",
    agentSummary: "Messages between Rome and the guardian's other agents, through Rome Cloud.",
    reviveProfile: (record) => reviveAgentsProfile(record),
    // The agent Rome Cloud assigned this Rome.
    accountIdOf: (record) => (typeof record.agentId === "string" && record.agentId) || null,
    grant: "cloud",
    auth: agentsScheme(client),
    capabilities: {
      messaging: agentsMessagingAdapter(client),
    },
  };
}
