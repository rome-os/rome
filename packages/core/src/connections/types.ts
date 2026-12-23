// Connection caller and builder contracts. Vocabulary: docs/design/connections.md.
//
// The runtime never inspects the contents of a credential's `material` (only
// the `expiresAt` envelope).

import type {
  ChannelMessage,
  ChatDescriptor,
  ChatId,
  ChatSettingsControl,
  MessageReceipt,
  OutgoingMessage,
  Attachment,
} from "@rome-os/app-runtime";
import type { AccountLink } from "@rome/api-types/account-agents";
import type { AutoFollow, ConnectionIntro } from "./intro.js";
import type {
  ChatLink,
  Community,
  FinishesOn,
  NeededSetting,
} from "@rome/api-types/connection-kinds";
import type { Effect, Scope } from "effect";
import type {
  CredentialRejected,
  Disconnected,
  NotTakenBack,
  RenewalUnavailable,
} from "./errors.js";
import type { Service, ToolResult } from "./service.js";
import type { OldCalls } from "./connectors/old-calls.js";
import type { Message } from "./message.js";
import type { Settled } from "./actor/talker.js";
import type { LiveMailWatcher, MailWatcher } from "./mail-watch.js";
import type { Pull, Puller } from "./pull.js";
import type { KindChatRules } from "../chat-settings/rules.js";

// ── Talk ─────────────────────────────────────────────────────────────────────
// A Connection's conversational surface, as its builder implements it
// (`Talker`). Only the channel ports (chats/connected-accounts/connection-ports.ts) reach it,
// through `Connection.withTalker`: apps reach channels through the channels
// service (actions) or a hook's `channels`. A talker delivers each message as
// a Connections `Message` (message.ts): the platform's facts, with no
// addressing. The ports turn it into the `ChannelMessage` apps receive.
//
// A talker's calls are Effects. `Connection.withTalker` runs them, and its
// callers get promises. A call fails with `CredentialRejected` when the platform
// refused the grant, which runs the grant's fault flow.

/** The conversations a Connection can see, for conversation settings. */
export interface TalkDirectory {
  listConversations(input: {
    query?: string;
    cursor?: string;
    limit: number;
    includeTopics?: boolean;
    /** Also the threads the platform has archived, read from the platform.
     *  Implies `includeTopics`. */
    includeArchived?: boolean;
  }): Effect.Effect<{ conversations: ChatDescriptor[]; nextCursor?: string }, Error>;
}

/** What one read of a chat's history asks the platform for. Every bound is
 *  optional, and `limit` is already defaulted and capped. */
export interface TalkHistoryRead {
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

/** A chat's history as the platform keeps it, read live, so it holds
 *  messages Rome never heard. */
export interface TalkHistory {
  /** The chat's messages within the bounds, newest first, at most `limit`.
   *  Fails with an error naming the chat when the account may not read it. */
  read(chatId: ChatId, read: TalkHistoryRead): Effect.Effect<ChannelMessage[], Error>;
}

/** Showing a chat that a message is being written: a typing indicator that
 *  lapses on its own after a few seconds, so a caller shows it again while the
 *  writing lasts. Core drives it by the same rule as the dashboard's typing
 *  dots (core/message-writing.ts). */
export interface TalkTyping {
  show(chatId: ChatId): Effect.Effect<void, Error>;
}

/** Reacting to a message in a chat with an emoji, as the account. */
export interface TalkReactions {
  add(chatId: ChatId, messageId: string, emoji: string): Effect.Effect<void, Error>;
  /** Takes the account's own reaction `emoji` off the message. One that is
   *  not there counts as taken off. */
  remove(chatId: ChatId, messageId: string, emoji: string): Effect.Effect<void, Error>;
}

/** Messages to one account of the platform, which no other account reads. */
export interface TalkPrivateMessaging {
  /**
   * Delivers `text` to account `accountId` so that no other account can read
   * it. `chatId` is the chat the text answers, and `accountId` is the sender
   * id the kind reports on a delivered `Message`. The kind chooses where the
   * platform shows it. `options.replyToMessageId` names the message the text
   * answers, as `OutgoingMessage.replyToMessageId` does, so a kind that shows
   * the text in the chat shows it beside that message, in its thread when it
   * is in one. Succeeds once the platform took the message, and fails with
   * {@link PrivateMessageRefused} when the platform cannot show that account
   * a private message.
   */
  sendOnlyTo(
    chatId: ChatId,
    accountId: string,
    text: string,
    options?: PrivateMessageOptions,
  ): Effect.Effect<void, Error>;
}

/** Where a private message sits among the chat's messages. */
export interface PrivateMessageOptions {
  /** The message the private message answers, one of the kind's message ids. */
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

/** Saving a delivered message's attachments where Rome can read them. */
export interface TalkInboundMedia {
  materialize(message: ChannelMessage): Effect.Effect<Attachment[], Error>;
}

/** Showing on the platform that Rome works on a message. */
export interface TalkActivity {
  begin(input: {
    chatId: ChatId;
    messageId?: string;
  }): Effect.Effect<TalkActivitySession | null, Error>;
}

export interface TalkActivitySession {
  update(state: "thinking" | "working"): Effect.Effect<void, Error>;
  finish(result: "done" | "error"): Effect.Effect<void, Error>;
}

/** Reaching one account directly. Contract: `ChannelDirectMessaging`, the port
 *  it backs. */
export interface TalkDirectMessaging {
  /** The chat that reaches `channelUserId`, or null when the kind cannot
   *  produce one. */
  chatFor(channelUserId: string): Effect.Effect<ChatId | null, Error>;
}

export interface TalkFeatureMap {
  inboundMedia: TalkInboundMedia;
  activity: TalkActivity;
  typing: TalkTyping;
  reactions: TalkReactions;
  directory: TalkDirectory;
  history: TalkHistory;
  directMessaging: TalkDirectMessaging;
  privateMessaging: TalkPrivateMessaging;
}

export type TalkFeatureName = keyof TalkFeatureMap;

/**
 * What a talker offers beyond sending and hearing, one optional field per
 * channel port it backs. An absent field is the declaration that the talker
 * does not offer it. The registry reads a field each time it is used, so a
 * getter defined on the talker literal stays live; spreading an object into the
 * talker reads its getters once.
 */
export type TalkFeatures = { [K in TalkFeatureName]?: TalkFeatureMap[K] };

export type ConnectionId = string; // opaque; minted with crypto.randomUUID()
export type GrantName = string;
export type Capability = "chat" | "act";
export type SecretRecord = Record<string, string>;
/**
 * The non-secret half of a grant's grant outcome. Like SecretRecord, this
 * is deliberately opaque to the connection framework: each integration owns
 * the keys and value shapes it stores here.
 */
export type ProfileRecord = Record<string, unknown>;

// OutgoingMessage is the existing @rome-os/app-runtime shape (phase 2 collapses
// the message contract; do not invent a new shape now).
export type { ChatId, MessageReceipt, OutgoingMessage } from "@rome-os/app-runtime";

export interface OperationCall {
  operation: string;
  input?: unknown;
  /** Stable caller request id for an app-exposed write operation. */
  requestId?: string;
}
export type OperationResult = unknown;

export interface OperationDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  validateInput?(input: unknown): boolean;
  outputSchema?: Record<string, unknown>;
  /**
   * Opts this operation into the restricted App SDK broker. An absent value
   * keeps the operation Core-only.
   */
  appAccess?: {
    sideEffects: "read-only" | "write";
    requiredScopes?: string[];
    requiredScopeGroups?: string[][];
    /** Safe fields that describe a call. No longer shown to anyone; kept until
     * the descriptors that declare it drop it. */
    approvalPreview?: {
      summary: string;
      fields?: readonly {
        label: string;
        /** RFC 6901 JSON Pointer into the operation input. */
        inputPointer: string;
      }[];
    };
  };
}

/** Caller-facing Act handle. Outbound-only and synchronous. */
export interface Act {
  operations(): readonly OperationDescriptor[];
  invoke(call: OperationCall): Promise<OperationResult>;
  /** Runs one of the tools its service names (service.ts). */
  readonly callTool?: (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<ToolResult>;
  /** Present when the kind can list what the account holds and read it by id. */
  readonly pull?: Pull;
  /** Present when the kind's new mail can be watched. */
  readonly watch?: LiveMailWatcher;
}

export type GrantState = "unauthorized" | "authorized" | "degraded";

/** Per-grant view of a connection's authority. */
export interface AuthState {
  grants(): Record<GrantName, GrantState>;
}

/**
 * The credential record both sub-problems agree on. Opaque to
 * the runtime except for `expiresAt`.
 */
export interface Credential {
  material: SecretRecord;
  expiresAt: Date | "never";
}

/**
 * The framework's only universal identity surface. The ledger stores the opaque
 * `ProfileRecord`; the descriptor's `reviveProfile` re-parses a stored record
 * with the connection kind's own schema and maps the parsed plain data through the
 * connection kind's pure display function — the returned display object is what
 * satisfies this readonly interface. Kind-specific values that generic
 * readers can't render (scopes, workspace ids) stay on the parsed profile for
 * owner-side readers; they never widen this surface.
 */
export interface ProfileDisplay {
  readonly displayName: string | undefined;
  readonly handle: string | undefined;
  readonly email: string | undefined;
  readonly avatarUrl: string | undefined;
}

/** What a builder supplies per grant. */
export interface AuthScheme {
  /**
   * the guardian-facing setup for this grant. When present,
   * the generic setup surface (`POST
   * /api/connections/:id/grants/:name/setup`) drives it: a server-owned
   * coroutine that prompts/shows/redirects and returns a terminal grant
   * (credential + profile + an optional joined write). Absent for grants with
   * no dashboard setup (headless imports, OAuth redirect routes). Kept
   * `unknown`-free by importing the setup type lazily to avoid a cycle: see
   * `./setup/types.ts`.
   */
  setup?: import("./setup/types.js").SetupFn;
  /** Renews without the guardian. `CredentialRejected` breaks the grant: the
   *  platform refused, or only the guardian can give a new credential
   *  (`guardianOnly` in schemes.ts). `RenewalUnavailable`, like a throw, says
   *  nothing about the credential: it is retried and the grant is kept. An
   *  interrupt ends it when its time is up. */
  renew(cred: Credential): Effect.Effect<Credential, CredentialRejected | RenewalUnavailable>;
}

/** A live capability can remain unlocked while its provider transport is
 * temporarily impaired (for example, LinkedIn polls that keep failing while
 * the session stays signed in). This is runtime-only health: it must not mutate grant custody or
 * remove the caller-facing capability handle. */
export interface CapabilityDegradation {
  reason: string;
  /** When the runtime expects to retry automatically, if known. */
  retryAt?: string;
}

export type CapabilityStatus =
  | { state: "unlocked"; degradation?: CapabilityDegradation }
  | { state: "needs-auth"; missingGrants: GrantName[] }
  | { state: "unsupported" };

/**
 * Whether the platform accepts the connection's grant. A broken connection
 * keeps its account and that account's agent until the guardian gives access
 * again (docs/design/connections.md).
 */
export type ConnectionState = "working" | "broken";

/** One connection kind, one grant, up to two capabilities. */
export interface Connection {
  readonly id: ConnectionId;
  readonly connectionKind: string;
  readonly label: string;
  /** What its grant says of the account it reaches. Kept while broken. */
  readonly profile: ProfileRecord;
  /** When it was made. A disconnect ends it, and connecting again makes another. */
  readonly createdAt: Date;
  readonly auth: AuthState;
  /**
   * Broken when the grant is degraded, working when it is authorized. Null
   * while it is unauthorized: a disconnect ends the connection, so only one
   * whose removal failed, or one not yet granted, is neither.
   */
  state(): ConnectionState | null;
  /** Discovery with reasons — drives the dashboard and connect hints. */
  status(): Record<Capability, CapabilityStatus>;
  /** Whether `cap` is built and live now. `status()` reads the grants; this
   *  reads whether the capability's instance exists. */
  isUnlocked(cap: Capability): boolean;
  /**
   * Calls `call` with the talker of the live epoch and answers what it
   * returns, or undefined while chat is locked. An Effect it returns is run,
   * and the caller gets its promise. Running the talker is the registry's. A
   * `CredentialRejected` that `call` throws, or that its Effect fails with,
   * runs the grant's fault flow before it reaches the caller. Read the talker
   * inside `call` only: a talker held past it outlives a relock unguarded.
   */
  withTalker<T>(call: (talker: LiveTalker) => T): Settled<T> | undefined;
  /** Hears each message the live talker delivers until chat relocks, or null
   *  while chat is locked. */
  hearTalker(handler: (message: Message) => Promise<void>): (() => void) | null;
  /** A typed handle iff unlocked, else null — presence IS the runtime check. */
  get act(): Act | null;
}

/** What every push from the remote service looks like. Raw bytes + headers stay intact
 *  so origin verification can HMAC them. */
export type RawDelivery = { body: Uint8Array; headers: Record<string, string>; json: unknown };

/** A request from the instance's relay mailbox, as a connection gets it. */
export interface MailboxDelivery {
  /** Segments below the kind's endpoint, as the URL the platform posts to
   *  gave them. */
  path?: readonly string[];
  headers: Record<string, string>;
  body: Uint8Array | null;
}

/** What a mailbox request holds for the connection that reads it: messages,
 *  and events that are not messages, such as an account link or the platform
 *  removing Rome's app. */
export interface MailboxContents {
  messages: Message[];
  /** Run in order before the messages are delivered; a failure fails the
   *  request. A request answered `not_yet` or failed is sent again and every
   *  event runs again, so each must be safe to repeat. */
  events?: ReadonlyArray<Effect.Effect<void, Error>>;
}

/** A kind's reading of a mailbox request for one connection: `not_mine` when
 *  no account of this connection signed it, `rejected` when it is signed but
 *  holds nothing Rome can read, else what it holds (design issue #3322, D15). */
export type MailboxRead = "not_mine" | "rejected" | MailboxContents;

/** A capability's own state, kept beside its grant: one per grant, which
 *  today only a talker keeps (WhatsApp's, Slack's and Discord's apps'). */
export interface PrivateState {
  /** What was last saved, or null. */
  readonly load: Effect.Effect<SecretRecord | null, Error>;
  /** Interrupting it does not wait for the save, which goes on. */
  save(state: SecretRecord): Effect.Effect<void, Error>;
}

/** The runtime services builders need, handed to build(). */
export interface RuntimeKit {
  readonly connectionId: ConnectionId;
  /** What the capabilities keep for themselves while they run, such as
   *  WhatsApp's session keys or a cached key: the grant never changes with
   *  it. It belongs to the grant they were built on, so a new grant starts
   *  without it, and a save once that grant is gone does nothing. */
  readonly privateState: PrivateState;
  /** Takes what is sent to this connection directly, until the scope closes. */
  registerIngress(
    handler: (input: unknown) => Effect.Effect<unknown, Error>,
  ): Effect.Effect<void, never, Scope.Scope>;
  /** Reads this connection's requests from the instance's relay mailbox, until
   *  the scope closes.
   *  Connections runs what a request holds and delivers its messages through
   *  the live talker, answering the mailbox once Chats has recorded them. */
  registerMailboxReader(
    read: (request: MailboxDelivery) => Effect.Effect<MailboxRead, Error>,
  ): Effect.Effect<void, never, Scope.Scope>;
  // kit.webhook() lands in phase 6 — do not add it now.
}

/** How long a delivered message may wait to be recorded before its
 *  delivery rejects, so the platform can deliver it again. A chat records its
 *  messages one at a time, so a message waits behind its chat's earlier ones. */
export const DELIVERY_ACCEPT_TIMEOUT_MS = 2 * 60_000;

/** A delivery that a consumer refused to accept for now, though nothing is
 *  wrong with the message or its handler: the platform can deliver it again.
 *  Each kind of refusal is logged where it happens, so it is not a handler
 *  error (Talker.run). */
export class DeliveryRefused extends Error {}

/** A delivery's rejection when nothing records its message: recording
 *  stopped before the message was on record, or nobody records the channel
 *  now, as during a hook swap or while no app's message hook is loaded. A
 *  connection can let its platform deliver the message again without treating
 *  the refusal as a fault, and the message stays with the platform until
 *  recording is back. */
export class RecordingStopped extends DeliveryRefused {
  constructor() {
    super("dropped before it was recorded: recording stopped");
    this.name = "RecordingStopped";
  }
}

/** A delivery's rejection when its message was not recorded within
 *  {@link DELIVERY_ACCEPT_TIMEOUT_MS}, as behind a busy chat. The platform can
 *  deliver it again, and Chats records it once. */
export class NotRecordedInTime extends DeliveryRefused {
  constructor(timeoutMs: number) {
    super(`not recorded within ${timeoutMs}ms`);
    this.name = "NotRecordedInTime";
  }
}

/** What a running talker tells Connections. */
export interface TalkerEvents {
  /** A message heard, which returns at once and gives nothing to wait on
   *  (`Talker.run`). */
  deliver(message: Message): void;
  /** The platform refused the grant, from a talker that goes on running until
   *  Connections stops it. One that cannot go on fails instead. */
  rejected(fault: CredentialRejected): void;
}

/** Builder-side Talk implementation. */
export interface Talker extends TalkFeatures {
  /**
   * The transport while it runs, which calls `events.deliver` for each message
   * heard. An interrupt stops it. It fails with `CredentialRejected` when the
   * platform refused the grant, and then only a new credential starts another
   * talker. It fails with `Disconnected` when it lost the
   * platform: Connections then builds another talker after a wait. What it acquires in
   * its scope is released once it ends, after a fault is told.
   *
   * Order, per chat: `deliver` is called for a chat's messages in the order
   * the platform gave them, even when one needs a lookup first, such as a
   * reply's author. Core keeps the order `deliver` is called in, so a
   * Talker that calls it late for a slow message reorders the chat for good.
   * Different chats may deliver in any order. A `KeyedMutex` keyed by chat,
   * held from the platform's event to `deliver`, keeps the rule; the adapter
   * conformance suite checks it.
   *
   * `deliver` returns at once and gives nothing to wait on. A connection
   * that tells its platform only once Chats has a message on record reads
   * its mailbox requests instead (`RuntimeKit.registerMailboxReader`).
   */
  run(events: TalkerEvents): Effect.Effect<never, StreamFault, Scope.Scope>;
  /** The settings on the platform this account is missing, as the talker last
   *  read them there; any makes the connection need setup
   *  (docs/design/connections.md). Absent means the kind reads none. */
  neededSettings?(): NeededSetting[];
  /** True while a read of the talker's settings on the platform has not
   *  answered, so `neededSettings` may change within seconds and the account
   *  is marked as being checked. Absent means never. */
  checking?(): boolean;
  /** The communities the account is in, as the talker last read them on the
   *  platform, such as the Discord servers Rome's bot is in, for a kind whose
   *  account is told apart by them. Absent means the kind has none. */
  communities?(): Community[];
  send(chatId: ChatId, msg: OutgoingMessage): Effect.Effect<MessageReceipt, Error>;
}

/** A talker as `Connection.withTalker` shows it: running it is the registry's. */
export type LiveTalker = Omit<Talker, "run">;

/** Builder-side Act implementation of a kind that has no `service` yet. */
export interface Actor {
  /** The operations `invoke` runs. */
  operations?(): readonly OperationDescriptor[];
  /** Fails with `CredentialRejected` when the platform refuses the credential.
   *  An interrupt ends the wait, and a request already sent may still finish. */
  invoke?(call: OperationCall): Effect.Effect<OperationResult, Error>;
  readonly pull?: Puller;
  readonly watch?: MailWatcher;
  /** Ends the calls that must not outlive this credential epoch. Run once,
   *  when the epoch is torn down. Stateless actors may omit it. */
  readonly close?: Effect.Effect<void>;
}

export type StreamFault = CredentialRejected | Disconnected;

/**
 * Copies of a grant's credential for a consumer that can't read the store: an
 * out-of-process tool (the `gh`/git shell wrappers) or a sandboxed app (the
 * `connector` reading a tmpfs token file). The store keeps them in step with
 * what it saves (`connection-store.ts`): `sync` writes them from the saved
 * secret `material` and the kind's non-secret `profile` while the grant is
 * authorized, and `clear` removes them when no grant of the kinds that share
 * them is. A failure is logged and swallowed; the next save or boot writes
 * them again.
 */
export interface GrantCustody {
  sync(material: SecretRecord, profile: ProfileRecord): Promise<void>;
  clear(): Promise<void>;
}

/** The chat settings a kind's adapter reads and writes for its own chats,
 *  as in-chat commands do, and tells of the chats it sees. */
export type ChatSettingsPort = ChatSettingsControl & {
  observe?(descriptor: ChatDescriptor): void;
};

/** A connection kind declaration. */
export type ConnectionDescriptor = KindDeclaration &
  (
    | {
        /** The outside service the kind connects, for a kind whose accounts have
         *  tools. It says how to connect and renew, so the kind has no `auth`. */
        service: Service;
        /** Where that service is reached, or how the stored profile says it. */
        address: string | ((profile: ProfileRecord) => string);
        auth?: undefined;
      }
    | {
        /** How the guardian gives access. A connection holds one grant
         *  (docs/design/connections.md). Read it through `signInOf`. */
        auth: AuthScheme;
        service?: undefined;
        address?: undefined;
      }
  );

interface KindDeclaration {
  connectionKind: string;
  /** The kind's display name, as a person reads it ("GitHub"). A connection's
   *  own `label` is the kind id until someone renames it, so surfaces that name
   *  a service read this instead. A kind that leaves it unset shows its id. */
  label?: string;
  /** The name of the connection's one grant: the key the dashboard, the setup
   *  routes and the ledger know it by. */
  grant: GrantName;
  appAccessGuidance?(
    profile?: ProfileRecord,
  ): import("@rome/api-types/app-connection-access").AppAccessProviderGuidance;
  /** Revive a grant's stored opaque profile record: re-parse it with this
   *  connection kind's own schema, then map it through the connection kind's pure display
   *  function. Fail-closed — a record that no longer matches the schema throws
   *  rather than displaying sparsely. Generic readers consume only the returned
   *  display object; raw records never cross to generic surfaces. */
  reviveProfile?(record: ProfileRecord): ProfileDisplay;
  /** The settings on the platform an account of this kind needs but Rome
   *  cannot read there, from its stored profile, for the guardian to make sure
   *  of. They never make the connection need setup. Absent means none. */
  settingsToCheck?(record: ProfileRecord): NeededSetting[];
  /** How to open a chat with the account on its platform, from its stored
   *  profile; null for a profile that names no such link. */
  chatLinkOf?(record: ProfileRecord): ChatLink | null;
  /** Which field of the revived profile a mention of the account shows:
   *  the handle unless the kind says otherwise, as Feishu does, whose handle
   *  is its application id. */
  mentionedBy?: "handle" | "displayName";
  /** Copies of the credential outside the process (token files, shell auth),
   *  which the connection store keeps in step with each committed save.
   *  Omitted by connection kinds with no such copy — most descriptors. */
  custody?: GrantCustody;
  /**
   * Take back at the platform what the grant gave, when the guardian
   * disconnects: revoke a token, release a binding. It runs before the
   * connection is deleted, with the grant's material and profile, and only for
   * a disconnect the guardian asked for, never when a grant degrades. A
   * failure of the last try does not stop the disconnect: the
   * connection still ends, and the reason comes back to the guardian, since
   * the access may still be live at the platform. It is tried up to three
   * times, and runs again after a restart, so a run must finish what is left
   * and answer as done when the platform holds nothing of Rome's any more.
   * Omitted by kinds with nothing to take back.
   * An interrupt ends a try that runs out of time, after which another try
   * or the delete follows, so an interrupted run must change nothing more at
   * the platform.
   */
  onDisconnect?(grant: {
    material: SecretRecord;
    profile: ProfileRecord;
  }): Effect.Effect<void, NotTakenBack>;
  /** True when Rome no longer offers this kind: Add lists no placeholder for
   *  it and a grant that would start a new connection of it is refused, while
   *  a connection already made keeps working until it is disconnected.
   *  Vocabulary: docs/design/connections.md. */
  deprecated?: boolean;
  /** True when the Connections list (`GET /connections`'s `kinds`) leaves
   *  this kind out, with any account of it, while a connection already made
   *  keeps working. Clients draw the list as core answers it and filter
   *  nothing. Vocabulary: docs/design/connections.md. */
  unlisted?: boolean;
  /** Where connecting this kind is finished when not every client can:
   *  `"web"` when only the dashboard finishes it, as a setup that asks for a
   *  form or Rome's browser, or an account of use only after a step on the
   *  dashboard's page; `"computer"` when the dashboard must be on a device
   *  apart from the phone, as a QR code the phone's own app scans. The
   *  Connections list says so on the kind, so the iOS app neither starts a
   *  setup it cannot finish nor disconnects what it cannot connect. Absent,
   *  any client finishes it. Vocabulary: docs/design/connections.md. */
  finishesOn?: FinishesOn;
  /** True when Rome Cloud connects this kind (Email's address, Rome's Slack
   *  and Discord apps, Agents), so a Rome not linked to Rome Cloud cannot connect it
   *  and the list says why. */
  needsRomeCloud?: boolean;
  /** True when the guardian can add another account of this connection kind, each
   *  with its own Connection and channel. A connection kind that keeps its stores or
   *  adapter state under one channel, or is a single presence by nature
   *  (webchat, email), leaves it unset. Vocabulary:
   *  docs/domains/chats.md#account. */
  severalAccounts?: boolean;
  /** True when agents act on the platform with this kind's grant alone,
   *  through the connector's proxy, though the kind has no actor: `act` is
   *  then unlocked while every grant is authorized (connections/acts-with-grant.ts).
   *  Absent means they do not. */
  actsWithGrant?: boolean;
  /** The platform's own id for the account a grant's profile names (a bot id,
   *  an app id, an inbox address), or null when the profile names none. It reads
   *  the one field rather than parsing the strict profile schema, so a stored
   *  profile with an extra key still names its account.
   *  The ledger stores it on the grant with the account's platform. Grant
   *  refuses an account another live grant reaches on that platform, whatever
   *  its connection kind, and a fix that reaches another account
   *  (docs/design/connections.md). A connection kind that leaves it
   *  unset, or a profile it answers null for, is never refused. */
  accountIdOf?(profile: ProfileRecord): string | null;
  /** The kind of link an agent has to this kind's accounts: `own_account` for
   *  an account made for the agent, `delegate` for the guardian's own signed-in
   *  account. A kind that leaves it unset takes no agent. It is the one place
   *  that says which kinds take an agent. Vocabulary:
   *  docs/domains/chats.md#connected-account. */
  link?: AccountLink;
  /** True when a newly connected own account of this kind starts with the
   *  Concierge as its agent, so it answers from its first message. Absent, it
   *  starts with none until the guardian links one. */
  startsWithConcierge?: boolean;
  /** The chat rules the kind's chats offer the guardian, and the values it
   *  fixes for the rules it does not offer. Core owns the rules and runs
   *  them. A kind that hears messages declares it: one that leaves it unset
   *  runs as Core's undeclared rules, the session reset alone with every
   *  message waking the agent. A kind that offers nothing, as an official app,
   *  declares `{ offers: [] }`, so every rule runs at its default.
   *  Vocabulary: docs/domains/chats.md#chat-rule. */
  chatRules?: KindChatRules;
  /** What Rome follows for the person by itself once they connect a new
   *  account of the kind, such as Gmail's new mail. */
  autoFollow?: AutoFollow;
  /** @deprecated The names the service's tools had while one connection of a
   *  kind was assumed, each with the call it is now. Routines saved under them
   *  are rewritten at boot (connectors/old-calls.ts). */
  oldCalls?: OldCalls;
  /** The account as a call names it, for a service whose shown names can repeat,
   *  such as two bots of one name. Unique within the service. Absent, it is the
   *  name the profile shows. */
  accountText?(record: ProfileRecord): string | undefined;
  /** What Rome says once an account of the kind is connected. Absent, it says
   *  nothing. Vocabulary: docs/design/connections.md#intro. */
  intro?: ConnectionIntro;
  capabilities: Partial<{
    talker: {
      build(cred: Credential, kit: RuntimeKit): Talker;
      degradation?(instance: Talker): CapabilityDegradation | null;
      /** False when the talker can never send, so the channel it backs has no
       *  `send` port. Absent means it can. */
      sends?: boolean;
      /** False when this Talk's deliveries do not back the channel's `inbound`
       *  port, so that channel has none. It says what the Talk backs, not what
       *  the talker does: webchat's talker is wired to `deliver`, but its turns
       *  start from its own route. Absent means the deliveries back it. */
      receives?: boolean;
      /** True when the talker reads a chat's history from the platform
       *  (`TalkHistory`), so the channel it backs has a `messages` port read
       *  live. Absent means it does not, and the channel reads no messages. */
      reads?: boolean;
      /** True when the surface that delivers this channel's next human turn
       *  renders interactive cards, so an agent may pause on one for a reply.
       *  Absent means it does not, and a card falls back to prose. */
      interactiveCards?: boolean;
      /** False when every message in a conversation already reaches the agent
       *  as a turn, so a prompt needs no preamble of stored messages the agent
       *  has not seen. Absent means the channel stores messages the agent
       *  never saw, such as other people's lines in a group. */
      promptContext?: boolean;
    };
    actor: {
      /** Static discovery contract for App SDK operations. Required when any
       * operation opts into `appAccess`. */
      operations?: readonly OperationDescriptor[];
      /** Present when the actor has a `pull`, so an account of the kind is
       *  known to be a source also while it is broken and has no actor. */
      pulls?: {
        /** Whether a grant with these scopes lets it list and read. */
        granted(scopes: readonly unknown[]): boolean;
      };
      build(cred: Credential, kit: RuntimeKit): Actor;
    };
  }>;
}
