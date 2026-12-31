// What a chat app implements so that Rome can talk through it. Beside
// `Service` (../service.ts), which does the same for the service's
// tools. Vocabulary: docs/design/connections.md.

import type {
  Attachment,
  ChannelMessage,
  ChatDescriptor,
  ChatId,
  MessageReceipt,
  OutgoingMessage,
} from "@rome-os/app-runtime";
import type { ChatLink, Community, NeededSetting } from "@rome/api-types/connection-kinds";
import type { KindChatRules } from "@rome/api-types/chat-rules";
import type { Effect, Scope } from "effect";
import type { CredentialRejected, Disconnected } from "../errors.js";
import type { Message } from "./message.js";
import type { CapabilityDegradation, Held, RuntimeKit } from "../types.js";

declare const checked: unique symbol;

/** How Rome reaches one chat app. Only {@link messagingAdapter} makes one, so
 *  its features and its client always agree. */
export interface MessagingAdapter {
  readonly [checked]: true;
  /** Whose the app's accounts are: made for Rome, such as a bot, or a person's
   *  own that Rome signed in to. */
  readonly whose: "rome" | "person";
  /** The chat rules the guardian may set on the app's chats, and the values it
   *  fixes for the rest. Rome owns the rules and runs them.
   *  Vocabulary: docs/domains/chats.md#chat-rule. */
  readonly chatRules: KindChatRules;
  /** What the app can do beyond receiving and sending. It is the same while a
   *  connection needs a new sign-in. */
  readonly features: readonly MessagingFeature[];
  /** False when no message of the app reaches Rome, so its channel has no
   *  `inbound` port. */
  readonly receives?: false;
  /** A client that uses the credential of `account` until it is stopped. A renewed
   *  credential takes another. */
  createClient(account: Held, kit: RuntimeKit): AnyMessagingClient;
}

/** What code above the connections may know of a messaging adapter. */
export type MessagingFacts = Pick<
  MessagingAdapter,
  "whose" | "chatRules" | "features" | "receives"
>;

/** Receives and sends for one connection, with exactly the features its adapter
 *  names. A call fails with `CredentialRejected` when the platform refused the
 *  credential, which runs the grant's fault flow. */
export type MessagingClient<F extends MessagingFeature = never> = {
  /**
   * Hands over each message until it is interrupted. It fails with
   * `CredentialRejected` when the platform refused the credential, and then only
   * a new credential starts another client. A client that goes on after a
   * refusal, until Connections stops it, tells `rejected` instead. It fails with
   * `Disconnected` when it lost the platform: Connections then makes another
   * client after a wait. What it acquires in its scope is released once it ends,
   * after a fault is told.
   *
   * Order, per chat: `deliver` is called for a chat's messages in the order the
   * platform gave them, even when one needs a lookup first, such as a reply's
   * author. Core keeps the order `deliver` is called in, so a client that calls
   * it late for a slow message reorders the chat for good. Different chats may
   * deliver in any order. A `KeyedMutex` keyed by chat, held from the platform's
   * event to `deliver`, keeps the rule; the adapter conformance suite checks it.
   *
   * `deliver` returns at once and gives nothing to wait on. A connection that
   * tells its platform only once Chats has a message on record reads its mailbox
   * requests instead (`RuntimeKit.registerMailboxReader`).
   */
  receive(
    deliver: (message: Message) => void,
    rejected: (fault: CredentialRejected) => void,
  ): Effect.Effect<never, ReceiveFault, Scope.Scope>;
  send(chatId: ChatId, message: OutgoingMessage): Effect.Effect<MessageReceipt, Error>;
  /** Absent when the client reads nothing about its account. */
  readonly status?: AccountStatus;
} & Pick<MessagingFeatures, F>;

/** A client of any app, whose adapter's `features` say which of them it has. */
export type AnyMessagingClient = MessagingClient & Partial<MessagingFeatures>;

export type ReceiveFault = CredentialRejected | Disconnected;

export interface MessagingFeatures {
  /** The spaces of the account now: together they hold every chat it is in, and
   *  each message names its own (`MessageWhere.space`). Only an app that divides
   *  an account has it. Fails when the app cannot say. */
  spaces: { list(): Effect.Effect<Space[], Error> };
  /** Reacting to a message with an emoji, as the account. */
  reactions: {
    add(chatId: ChatId, messageId: string, emoji: string): Effect.Effect<void, Error>;
    /** Takes the account's own reaction off. One that is not there counts as
     *  taken off. */
    remove(chatId: ChatId, messageId: string, emoji: string): Effect.Effect<void, Error>;
  };
  /** Shows that Rome is typing. It lapses by itself after a few seconds, so a
   *  caller shows it again while the writing lasts. */
  typing: { show(chatId: ChatId): Effect.Effect<void, Error> };
  /** Shows that Rome is working on a message, until the answered Effect is run. */
  working: {
    show(chatId: ChatId, messageId: string): Effect.Effect<Effect.Effect<void, Error>, Error>;
  };
  /** A chat's messages as the platform keeps them, read live, so they include
   *  those Rome never heard. */
  history: {
    /** The messages within the bounds, newest first, at most `limit`. Fails with
     *  an error naming the chat when the account may not read it. */
    read(chatId: ChatId, range: HistoryRange): Effect.Effect<ChannelMessage[], Error>;
  };
  /** The chats the account is in. */
  chats: { list(request: ChatsRequest): Effect.Effect<ChatsPage, Error> };
  /** The direct chat with an account, or null when there can be none.
   *  Contract: `ChannelDirectMessaging`, the port it backs. */
  directChats: { find(accountId: string): Effect.Effect<ChatId | null, Error> };
  /** A reply that one account alone can see. */
  privateReplies: {
    /**
     * Delivers `reply` to `accountId`, the sender id the app reports on a
     * `Message`, as an answer in `chatId`. The app chooses where the platform
     * shows it: one that shows it in the chat shows it beside the message it
     * answers, in that message's thread. Succeeds once the platform took it, and
     * fails with {@link PrivateMessageRefused} when the platform cannot show that
     * account a private message.
     */
    send(chatId: ChatId, accountId: string, reply: PrivateReply): Effect.Effect<void, Error>;
  };
  /** Saves a message's attachments where Rome can read them. */
  attachments: { save(message: ChannelMessage): Effect.Effect<Attachment[], Error> };
}

export type MessagingFeature = keyof MessagingFeatures;

/** A group of an account's chats that Rome listens to together or not at all,
 *  such as one server's channels, or all direct messages. A chat is in exactly
 *  one. */
export interface Space {
  /** Stays the same when Rome leaves and comes back, and is never the
   *  account's own id. */
  readonly id: string;
  readonly name: string;
}

/** Which of a chat's messages a read asks for. Every bound is optional, and
 *  `limit` is already defaulted and capped. */
export interface HistoryRange {
  /** Only messages said at or after this instant. */
  since?: Date;
  /** Only messages said at or before this instant. */
  until?: Date;
  /** Only messages said before the one with this platform id. */
  olderThan?: string;
  /** Only messages said after the one with this platform id: the `limit`
   *  right after it. Not with `olderThan`. */
  newerThan?: string;
  limit: number;
}

export interface ChatsRequest {
  query?: string;
  cursor?: string;
  limit: number;
  includeTopics?: boolean;
  /** Also the threads the platform has archived, read from the platform.
   *  Implies `includeTopics`. */
  includeArchived?: boolean;
}

export interface ChatsPage {
  conversations: ChatDescriptor[];
  nextCursor?: string;
}

export interface PrivateReply {
  text: string;
  /** The message it answers, one of the app's message ids. */
  replyToMessageId?: string;
}

/** The platform cannot show the account a private message, as when it takes
 *  no direct messages or is not in the chat. Nothing was delivered. */
export class PrivateMessageRefused extends Error {
  readonly accountId: string;

  constructor(accountId: string, reason: string, options?: { cause?: unknown }) {
    super(`cannot send account ${accountId} a private message: ${reason}`, options);
    this.name = "PrivateMessageRefused";
    this.accountId = accountId;
  }
}

/** What a running client knows of its account on the platform. An absent member
 *  is one the app has nothing to say of. */
export interface AccountStatus {
  /** The settings on the platform this account is missing. Any makes the
   *  connection need setup (docs/design/connections.md). */
  neededSettings?(): NeededSetting[];
  /** True while a read of those settings has not answered, so they may change
   *  within seconds. */
  checking?(): boolean;
  /** The settings this account needs that Rome cannot read on the platform, for
   *  the guardian to make sure of. They never make the connection need setup. */
  settingsToCheck?(): NeededSetting[];
  /** How to open a chat with the account on the platform, or null when nothing
   *  says. */
  chatLink?(): ChatLink | null;
  /** The name a mention of the account shows, or null when nothing says. Absent,
   *  it is the account's handle. */
  mentionedAs?(): string | null;
  /** The communities the account is in, for an app whose account is told apart
   *  by them. */
  communities?(): Community[];
  /** Why receiving is impaired while the sign-in stays good, or null. */
  degradation?(): CapabilityDegradation | null;
}

/** Writes an adapter. It does not compile when the client lacks a named feature
 *  or has one that is not named. */
export function messagingAdapter<const F extends MessagingFeature = never>(adapter: {
  whose: MessagingAdapter["whose"];
  chatRules: KindChatRules;
  features: readonly F[];
  receives?: false;
  createClient(account: Held, kit: RuntimeKit): MessagingClient<F> & Without<F>;
}): MessagingAdapter {
  return adapter as unknown as MessagingAdapter;
}

// Conditional, so that TypeScript resolves it before it types the parameters of
// the client's methods. The mapped type alone would make them all `any`.
type Without<F extends MessagingFeature> = [F] extends [MessagingFeature]
  ? { readonly [Unnamed in Exclude<MessagingFeature, F>]?: never }
  : never;
