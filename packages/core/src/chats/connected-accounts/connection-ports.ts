/**
 * The `send`, `inbound` and `directory` ports of a channel a Connection
 * backs.
 * A connection kind's channels each have their own name, and the Connection that backs
 * one is looked up by that name when a port is used, so a port outlives any
 * one Connection epoch.
 * Contract: `Channel` (channel.ts), `ChannelInbound` (the apps SDK).
 */

import type {
  Account,
  ChannelActivity,
  ChannelInbound,
  ChannelInboundMedia,
  ChannelMessage,
  ChatId,
  InboundEvent,
  ChannelDirectMessaging,
  MessageReceipt,
  OutgoingMessage,
} from "@rome-os/app-runtime";
import { SendRefused } from "@rome-os/app-runtime";
import type { Effect } from "effect";
import type { HistoryRange, MessagingFeature } from "../../connections/messaging/adapter.js";
import type { Connection, LiveMessagingClient } from "../../connections/types.js";
import { type ConnectionRegistry, settled } from "../../connections/index.js";
import type { ChannelRecordsRepository } from "../../db/repositories/channel-records.js";
import { createLogger } from "../../logger.js";
import {
  type Admission,
  type MessageEntry,
  OrderedAdmission,
  type OrderedAdmissionOptions,
} from "./admission.js";
import { channelMessageOf } from "./channel-message.js";
import {
  AccountNotConnected,
  type AccountChats,
  type ChannelSend,
  type PrivateSend,
} from "./connected-account.js";
import { ChatBuffers } from "../../participation/conversation-buffer.js";
import { markArrival } from "../../participation/entrance.js";
import type { Entry } from "../../participation/entry.js";
import { type Messages, queryLimit } from "../history/messages.js";

const log = createLogger("channel-ports");

/** Talk Connections already reported as unlocking with no channel record, so
 *  each is reported once, not once per port of its connection kind. */
const reportedUnrecorded = new Set<string>();

export interface ConnectionPortsDeps {
  registry: Pick<ConnectionRegistry, "find" | "getDescriptor" | "onUnlocked" | "registeredKinds">;
  /** The channel's admission, run before a subscriber hears a
   *  message, which is what gives these ports rule R1. Absent, every message
   *  is admitted. */
  admit?: Admission;
  admission?: OrderedAdmissionOptions;
  /** Whether each admitted message is let in, asked once before any subscriber
   *  hears it. The event is marked with the answer (participation/entrance.ts).
   *  Absent, no event is marked. */
  entry?: MessageEntry;
  /** Names the channel each Connection backs. A Connection it answers null
   *  for backs no port. */
  channelOf: ChannelOf;
  /** Which Connections the inbound port hears. Absent, every one is heard. */
  listening?: InboundListening;
  /** The account each Connection reaches, which an inbound message names as
   *  the one it arrived on. Absent, or null for a Connection, a message names
   *  none. */
  accountOf?: (connectionId: string) => Account | null;
  /** Hears each inbound message an admitted sender sends, before anything
   *  else does, so what the sender called themselves reaches the account
   *  profile cache (account-profiles.ts). Must not throw. */
  heard?: (message: ChannelMessage) => void;
  /** Settles once the consumer that accepts inbound messages, Chats, has
   *  accepted message `messageId` said in `chatId` on `channel` through
   *  Connection `connectionId` (MessagingClient.receive). Called before the message is
   *  handed to any subscriber. Absent, a message counts as accepted once it
   *  is handed over. */
  accepted?: (
    channel: string,
    ref: { connectionId: string; chatId: string; messageId: string },
  ) => Promise<void>;
}

/**
 * Whether an inbound port hears a Connection now, by its id. `onChange` tells
 * each port the id of a Connection whose answer may have changed, and the port
 * reads `listens` again. A port reads `listens` when a Connection unlocks and
 * on each change, never per message.
 */
export interface InboundListening {
  listens(connectionId: string): boolean;
  onChange(listener: (connectionId: string) => void): void;
}

/** The name of the channel a Connection backs, or null when it backs none.
 *  A null matches no channel, so such a Connection backs no port. */
export type ChannelOf = (connection: Pick<Connection, "id" | "connectionKind">) => string | null;

/**
 * The channel each Connection backs, as `records` holds it. A Connection of a
 * connection kind with a Talk that has no record backs no channel, rather than its
 * connection kind's first one: it has none while `registry.remove` evicts it after
 * vacating its row, and taking the first channel then would merge it with the
 * Connection that backs that one. A Connection of a connection kind without a Talk
 * backs no recorded channel, and answers its connection kind's name.
 */
export function recordedChannelOf(
  records: Pick<ChannelRecordsRepository, "idOf">,
  talks: (connectionKind: string) => boolean,
): ChannelOf {
  return (connection) =>
    records.idOf(connection.id) ??
    (talks(connection.connectionKind) ? null : connection.connectionKind);
}

export interface ConnectionPorts {
  send: ChannelSend | null;
  inbound: ChannelInbound | null;
  directory: AccountChats;
  /** The chat history the platform keeps, read live, where the Talk reads
   *  it (`reads`). Null otherwise. */
  messages: Messages | null;
}

/**
 * The ports a connection kind's Talk backs for the channel named `channel`, or null
 * when the connection kind has no Talk. `channel` defaults to the connection kind's own name,
 * its first channel.
 *
 * Building the ports subscribes the inbound port to the channel's messages for
 * the registry's lifetime, while `deps.listening` hears each Connection, and
 * admission runs once per message for each subscription. So build one set per
 * registry and channel, as `channelList` does: a second set would run
 * admission twice.
 */
export function connectionPorts(
  deps: ConnectionPortsDeps,
  connectionKind: string,
  channel: string = connectionKind,
): ConnectionPorts | null {
  const adapter = deps.registry.getDescriptor(connectionKind)?.capabilities.messaging;
  if (!adapter) return null;
  const backing: Backing = { deps, connectionKind, channel };
  return {
    send: connectionSend(backing),
    inbound: adapter.receives === false ? null : connectionInbound(backing),
    directory: connectionDirectory(backing),
    messages: adapter.features.includes("history") ? connectionMessages(backing) : null,
  };
}

/** One channel's ports: the connection kind whose Talk backs them, and the channel's
 *  name, which picks out the Connections behind it. */
interface Backing {
  deps: ConnectionPortsDeps;
  connectionKind: string;
  channel: string;
}

/** The Connections backing the channel now, in registry order. */
function connectionsOf(backing: Backing): Connection[] {
  const { deps, connectionKind, channel } = backing;
  return deps.registry
    .find(connectionKind)
    .filter((connection) => deps.channelOf(connection) === channel);
}

/**
 * The conversations a channel's Connection can see. An app may not list them, so the port is present for every channel a
 * Talk backs, and one whose Connection lists none answers empty.
 */
function connectionDirectory(backing: Backing): AccountChats {
  const { connectionKind } = backing;
  return {
    async listConversations({ connectionId, ...input }) {
      const connections = connectionsOf(backing).filter(
        (connection) => !connectionId || connection.id === connectionId,
      );
      const listed = await Promise.all(
        connections.map(async (connection) => {
          try {
            const result = await connection.withMessagingClient((client) =>
              client.chats?.list(input),
            );
            return result?.conversations ?? [];
          } catch (err) {
            log.warn("channel_directory.failed", {
              connectionId: connection.id,
              connectionKind,
              error: err instanceof Error ? err.message : String(err),
            });
            return [];
          }
        }),
      );
      return listed.flat();
    },
  };
}

/**
 * A chat's history read live from the platform through the Connection that
 * backs the channel now, one chat at a time. A cursor from an earlier page
 * (`after`) names the message the page ended on, so it reads as `olderThan`
 * that message. With no bound, it reads back as far as `limit` reaches.
 */
function connectionMessages(backing: Backing): Messages {
  const { channel } = backing;
  return {
    live: true,
    byAccount: null,
    async query({ chatId, since, until, after, olderThan, newerThan, limit }) {
      if (!chatId) {
        throw new Error(`Channel "${channel}" reads one chat at a time: name its chatId`);
      }
      const connection = connectionFor(backing);
      if (!connection) throw new AccountNotConnected(channel);
      if (!offers(connection, "history")) {
        throw new Error(`Channel "${channel}" reads no messages while its connection is locked`);
      }
      const cursorId = after ? messageIdOf(after.ref) : undefined;
      const read: HistoryRange = {
        // A live read keeps the platform's own precision, so `since` is not rounded.
        ...(since ? { since } : {}),
        ...(until ? { until } : {}),
        ...((cursorId ?? olderThan) ? { olderThan: cursorId ?? olderThan } : {}),
        ...(newerThan ? { newerThan } : {}),
        limit: queryLimit(limit),
      };
      const messages = await callClient(connection, (client) => client.history?.read(chatId, read));
      // A later channel of the kind names itself, not the kind's first one.
      return messages.map((message) => ({ ...message, channel }));
    },
  };
}

/** The platform id of the message a cursor's ref names, which is
 *  `<chatId>:<messageId>` (`channelMessageOrder`). The chat part is not
 *  checked: a live read's message ids are unique across chats, so one from
 *  another chat is still a bound in time. */
function messageIdOf(ref: string): string {
  return ref.slice(ref.lastIndexOf(":") + 1);
}

/** The Connection that backs the channel now. A channel is one presence, so
 *  at most one Connection backs it. */
function connectionFor(backing: Backing): Connection | null {
  return connectionsOf(backing)[0] ?? null;
}

/**
 * Sends on `connection`'s live client. A Connection whose credentials are
 * locked or degraded has none, and sending on it refuses with
 * {@link AccountNotConnected}, as a channel no Connection backs does.
 */
export async function sendThrough(
  connection: Connection,
  chatId: ChatId,
  message: OutgoingMessage,
): Promise<MessageReceipt> {
  const sent = connection.withMessagingClient((client) => client.send(chatId, message));
  if (!sent) throw new AccountNotConnected(connection.connectionKind);
  return sent;
}

/** Whether `connection`'s live client offers `feature` now. */
function offers(connection: Connection, feature: MessagingFeature): boolean {
  return connection.withMessagingClient((client) => client[feature] !== undefined) ?? false;
}

/** Calls one of `connection`'s features as it is when called, which
 *  rejects once the client no longer offers it. */
async function callClient<T>(
  connection: Connection,
  call: (client: LiveMessagingClient) => Effect.Effect<T, Error> | undefined,
): Promise<T> {
  const called = connection.withMessagingClient(call);
  if (!called) throw new AccountNotConnected(connection.connectionKind);
  return called;
}

function connectionSend(backing: Backing): ChannelSend {
  const { channel } = backing;
  // What `direct` answers while no Connection exists for the channel: the
  // lookup itself says so, the way `send` does, rather than passing for a
  // channel that cannot reach an account directly.
  const notConnected = () => Promise.reject(new AccountNotConnected(channel));
  const unbacked: ChannelDirectMessaging = { chatFor: notConnected, conversationFor: notConnected };
  const unbackedPrivately: PrivateSend = { sendOnlyTo: notConnected };
  return {
    async send(chatId, message) {
      const connection = connectionFor(backing);
      if (!connection) throw new AccountNotConnected(channel);
      return sendThrough(connection, chatId, message);
    },
    get direct() {
      const connection = connectionFor(backing);
      if (!connection) return unbacked;
      // While talk is locked, nothing says direct messaging is missing, so the
      // lookup stands and asks whichever client is live when it is called.
      const offered = connection.withMessagingClient((client) => client.directChats !== undefined);
      if (offered === false) return null;
      const chatFor = (channelUserId: string) =>
        callClient(connection, (client) => client.directChats?.find(channelUserId));
      const direct: ChannelDirectMessaging = { chatFor, conversationFor: chatFor };
      return direct;
    },
    get privately() {
      const connection = connectionFor(backing);
      if (!connection) return unbackedPrivately;
      // As `direct`: while talk is locked, the port stands and asks whichever
      // client is live when it is called.
      const offered = connection.withMessagingClient(
        (client) => client.privateReplies !== undefined,
      );
      if (offered === false) return null;
      const privately: PrivateSend = {
        async sendOnlyTo(chatId, accountId, text, options) {
          // Every kind would send a blank text as an empty message, which its
          // platform refuses in its own words.
          if (!text.trim()) {
            throw new SendRefused("empty", `A private message to ${accountId} needs text`);
          }
          return callClient(connection, (client) =>
            client.privateReplies?.send(chatId, accountId, { text, ...options }),
          );
        },
      };
      return privately;
    },
    get activity() {
      const connection = connectionFor(backing);
      if (!connection || !offers(connection, "working")) return null;
      const activity: ChannelActivity = {
        async begin({ chatId, messageId }) {
          if (!messageId) return null;
          const stop = await callClient(connection, (client) =>
            client.working?.show(chatId, messageId),
          );
          return { update: async () => {}, finish: () => settled(stop) };
        },
      };
      return activity;
    },
  };
}

/** R2 in the one form every channel shares: nothing to answer. */
function isAnswerable(message: ChannelMessage): boolean {
  return Boolean(message.text?.trim()) || message.attachments.length > 0;
}

function connectionInbound(backing: Backing): ChannelInbound {
  const { deps, channel } = backing;
  // One buffer set per subscription, so two subscriptions of one handler stay
  // two, and each subscription's conversations wait only on themselves (R4).
  const subscriptions = new Set<ChatBuffers<InboundEvent>>();
  // One subscription per Connection, fanned out to every handler. A new
  // epoch starts with no handlers, so each unlock subscribes again (R5).
  const attached = new Map<string, () => void>();
  const admission = new OrderedAdmission(deps.admit, deps.admission, deps.entry);

  // Each subscription's buffer hears one conversation's events one at a time,
  // in the order they are pushed here, which admission keeps as arrival
  // order (R4). A conversation is keyed by the Connection it arrived on as
  // well, so two Connections' conversations sharing an id never share a queue.
  // Dispatch returns once every event is buffered and Chats has accepted the
  // message (MessagingClient.receive), so a client can await its delivery before it
  // tells its platform. A subscription's waiting events are dropped when it ends
  // (R3); a handler already running keeps running, and its subscriber owns
  // stopping it.
  const dispatchFrom =
    (connectionId: string) =>
    async (
      message: ChannelMessage,
      entry: Entry | undefined,
      automated: boolean,
    ): Promise<void> => {
      // A client delivers the channel's own record, inbound, named after its
      // connection kind. The event names the channel and the account it
      // arrived on.
      const account = deps.accountOf?.(connectionId) ?? null;
      const named: ChannelMessage = { ...message, channel, ...(account ? { account } : {}) };
      // A message with nothing to answer still says who sent it.
      deps.heard?.(named);
      if (!isAnswerable(message)) return;
      const heard: InboundEvent = {
        kind: "message",
        message: named,
        ref: { connectionId, chatId: message.chatId },
      };
      const event = entry ? markArrival(heard, { entry, automated }) : heard;
      // Waited on from before any subscriber can hear it, so its recording
      // cannot come first.
      const accepted = deps.accepted?.(channel, {
        connectionId,
        chatId: message.chatId,
        messageId: message.messageId,
      });
      // A Connection id is a UUID, so the first colon ends it.
      const conversation = `${connectionId}:${message.chatId}`;
      for (const buffers of subscriptions) buffers.push(conversation, event);
      await accepted;
    };

  const listens = (connection: Connection): boolean =>
    deps.listening?.listens(connection.id) ?? true;

  // Admission runs whether or not anyone subscribes yet: the Agents channel
  // links an agent to the guardian even before Rome listens to it. A channel that is
  // not listened to hears nothing, so not even admission runs: its client
  // stays up for sending, and what it delivers reaches no handler.
  const attach = (connection: Connection): void => {
    attached.get(connection.id)?.();
    attached.delete(connection.id);
    // A removed Connection's subscription goes when its successor attaches.
    const live = new Set(connectionsOf(backing).map((each) => each.id));
    for (const [id, detach] of attached) {
      if (live.has(id)) continue;
      detach();
      attached.delete(id);
    }
    if (!listens(connection)) return;
    const dispatch = dispatchFrom(connection.id);
    const detach = connection.hearMessages((message) =>
      admission.deliver(
        connection,
        channelMessageOf(message, channel),
        (heard, entry) =>
          dispatch(heard, entry, message.sender.isBot === true || message.sender.viaApp === true),
        message.sender.installation,
      ),
    );
    if (detach) attached.set(connection.id, detach);
  };

  // Fires now for each Connection already unlocked, then at every unlock.
  deps.registry.onUnlocked("chat", (connection) => {
    if (connection.connectionKind !== backing.connectionKind) return;
    const named = deps.channelOf(connection);
    if (named === channel) attach(connection);
    // A record is claimed before a Talk Connection first unlocks, so a missing
    // one is a wiring fault, and this Connection's messages go unheard.
    if (named === null && !reportedUnrecorded.has(connection.id)) {
      reportedUnrecorded.add(connection.id);
      log.warn("channel_ports.unrecorded_connection", {
        connectionId: connection.id,
        connectionKind: connection.connectionKind,
      });
    }
  });

  // A Connection starts being heard once unlocked, and stops by dropping its
  // subscription. The subscribers stay, so a Connection heard again
  // reaches the same handlers.
  deps.listening?.onChange((changed) => {
    const connection = connectionsOf(backing).find((each) => each.id === changed);
    if (!connection) return;
    if (!listens(connection)) {
      attached.get(connection.id)?.();
      attached.delete(connection.id);
      return;
    }
    if (!attached.has(connection.id)) attach(connection);
  });

  return {
    subscribe(handler) {
      const subscription = new ChatBuffers<InboundEvent>(handler, {
        log,
        describe: (event) => ({ channel, messageId: event.message.messageId }),
      });
      subscriptions.add(subscription);
      return () => {
        subscriptions.delete(subscription);
        subscription.close();
      };
    },
    get media() {
      const connection = connectionFor(backing);
      if (!connection || !offers(connection, "attachments")) return null;
      const media: ChannelInboundMedia = {
        materialize: (message) =>
          callClient(connection, (client) => client.attachments?.save(message)),
      };
      return media;
    },
  };
}
