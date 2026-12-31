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
import type { ServiceAdapter, ServiceTool, ToolResult, ServiceClient } from "./service-adapter.js";
import type { OldCalls } from "./connection-layer/old-calls.js";
import type { Message } from "./messaging/message.js";
import type { AccountStatus, AnyMessagingClient, MessagingAdapter } from "./messaging/adapter.js";
import type { Pull, Puller } from "./pull.js";
import type { KindChatRules } from "../chat-settings/rules.js";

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
}
export type OperationResult = unknown;

export interface OperationDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /**
   * Opts this operation into the restricted App SDK broker. An absent value
   * keeps the operation Core-only.
   */
  appAccess?: {
    sideEffects: "read-only" | "write";
  };
}

/** Caller-facing Act handle. Outbound-only and synchronous. */
export interface Act {
  invoke(call: OperationCall): Promise<OperationResult>;
  /** Runs one of the tools its adapter names (service-adapter.ts). */
  readonly callTool?: (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<ToolResult>;
  /** Runs until the connection gets another client or is closed, and is then
   *  interrupted. */
  readonly followEvents?: ServiceClient["followEvents"];
  /** Reads the tools the service has now (`ServiceClient.listTools`). */
  readonly listTools?: (signal?: AbortSignal) => Promise<readonly ServiceTool[]>;
  /** Present when the kind can list what the account holds and read it by id. */
  readonly pull?: Pull;
}

export type GrantState = "unauthorized" | "authorized" | "degraded";

/** A messaging client as its callers see it: receiving is the registry's. */
export type LiveMessagingClient = Omit<AnyMessagingClient, "receive">;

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
  /** What the sign-in allowed, for a service that says. A renewal that says
   *  none leaves them as they were. */
  scopes?: readonly string[];
}

/**
 * The framework's only universal identity surface. The ledger stores the opaque
 * `ProfileRecord`; the descriptor's `reviveProfile` re-parses a stored record
 * with the connection kind's own schema and maps the parsed plain data through the
 * connection kind's pure display function — the returned display object is what
 * satisfies this readonly interface. Kind-specific values that generic
 * readers can't render (workspace ids) stay on the parsed profile for
 * owner-side readers; they never widen this surface.
 */
export interface ProfileDisplay {
  readonly displayName: string | undefined;
  readonly handle: string | undefined;
  readonly email: string | undefined;
  readonly avatarUrl: string | undefined;
}

/** The account a connection reaches, as its sign-in said it. */
export interface Account extends Partial<ProfileDisplay> {
  /** The service's own id for it, the same at every sign-in. Null for a service
   *  that never says. */
  id: string | null;
  /** What people and calls name it by, unique in the service: `yu@acme.com`. */
  name: string;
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
  /** The account it reaches, once a sign-in said it. Kept while broken. */
  readonly account?: Account;
  /** What its sign-in allowed, for a service that says. Kept while broken. */
  readonly scopes?: readonly string[];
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
   * Runs `call` on the messaging client that is live when the Effect starts, and
   * fails with `AccountNotConnected` when none is. A `CredentialRejected` runs
   * the grant's fault flow before it reaches the caller. Only Messaging
   * (held-messaging.ts) calls it.
   */
  useMessagingClient<A>(
    call: (client: LiveMessagingClient) => Effect.Effect<A, Error>,
  ): Effect.Effect<A, Error>;
  /** What the live messaging client last read about its account, and nothing
   *  while there is none. */
  accountStatus(): AccountStatus;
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
 *  today only a messaging client keeps (WhatsApp's, Slack's and Discord's apps'). */
export interface PrivateState {
  /** What was last saved, or null. */
  readonly load: Effect.Effect<SecretRecord | null, Error>;
  /** Interrupting it does not wait for the save, which goes on. */
  save(state: SecretRecord): Effect.Effect<void, Error>;
}

/** The runtime services builders need, handed to build(). */
export interface RuntimeKit {
  readonly connectionId: ConnectionId;
  /** The platform's own id for the account the grant reaches, or null when its
   *  profile names none (`accountIdOf`). */
  readonly accountId: string | null;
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
   *  the live client, answering the mailbox once Chats has recorded them. */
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
 *  error (MessagingClient.receive). */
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

/** Builder-side Act implementation of a kind that has no `adapter` yet. */
export interface Actor {
  /** Fails with `CredentialRejected` when the platform refuses the credential.
   *  An interrupt ends the wait, and a request already sent may still finish. */
  invoke?(call: OperationCall): Effect.Effect<OperationResult, Error>;
  /** Ends the calls that must not outlive this credential epoch. Run once,
   *  when the epoch is torn down. Stateless actors may omit it. */
  readonly close?: Effect.Effect<void>;
}

/**
 * Copies of a grant's credential for a consumer that can't read the store: an
 * out-of-process tool (the `gh`/git shell wrappers) or a sandboxed app (the
 * `connector` reading a tmpfs token file). Kinds that share copies have the same
 * custody. The store keeps them in step with what it saves
 * (`connection-store.ts`). A failure is logged and swallowed; the next save or
 * boot writes them again.
 */
export interface GrantCustody {
  /** Makes the copies those of `accounts`: every account of the kinds that share
   *  them, the one connected first leading, of which at least one works. */
  sync(accounts: readonly CopiedAccount[]): Promise<void>;
  /** Removes every copy, as none of the accounts works. */
  clear(): Promise<void>;
  /** What an agent has to know to use the copies of each of `accounts`, given in
   *  `sync`'s order. Null for one that has nothing to say. */
  usage?(accounts: readonly { profile: ProfileRecord; works: boolean }[]): (string | null)[];
}

/** An account whose credential has copies outside the store. */
export interface CopiedAccount {
  /** Absent while the account does not work. */
  material?: SecretRecord;
  profile: ProfileRecord;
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
        adapter: ServiceAdapter;
        /** The service's id, which leads the name of each of its tools: `gmail`.
         *  Never changes, as routines store it. Two kinds that reach one service
         *  have the same one, as GitHub's do. */
        serviceId: string;
        /** Where that service is reached, or how the stored profile says it. */
        address: string | ((profile: ProfileRecord) => string);
        auth?: undefined;
      }
    | {
        /** How the guardian gives access. A connection holds one grant
         *  (docs/design/connections.md). Read it through `accessOf`. */
        auth: AuthScheme;
        adapter?: undefined;
        serviceId?: undefined;
        address?: undefined;
      }
  );

interface KindDeclaration {
  connectionKind: string;
  /** The kind's display name, as a person reads it ("GitHub"). A connection's
   *  own `label` is the kind id until someone renames it, so surfaces that name
   *  a service read this instead. A kind that leaves it unset shows its id. */
  label?: string;
  /** One sentence or two in English for agents, on the kind's line of the
   *  `<connections>` header, connected or not: what Rome can do with it and what
   *  it cannot. The words people read are `about` and `intro`. */
  agentSummary?: string;
  /** The name of the connection's one grant: the key the dashboard, the setup
   *  routes and the ledger know it by. */
  grant: GrantName;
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
  /** Present for a service the person added by its address, with the one part
   *  of the address that may be shown. Rome offers it nowhere, so nothing lists
   *  it while it has no connection. */
  added?: {
    readonly host: string;
    /** What it lets the agent do, a line for each of its tools. */
    readonly lets: readonly string[];
    /** The service lets Rome in without a sign-in and offers none, so it has one
     *  account. */
    readonly open: boolean;
  };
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
  /** True when the kind's account is Rome's own, such as Rome's mail address, and
   *  nobody signs in to it. Rome holds one. The guardian can add any number of
   *  accounts of every other kind, each with its own Connection and channel.
   *  Vocabulary: docs/domains/chats.md#account. */
  romesOwnAccount?: boolean;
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
  /** Whether `recorded`, a connected account's profile whose id is not that of
   *  `signedIn`, is the same account all the same. For a kind that came to read
   *  the id from something else, so an account connected before is known again. */
  knowsAgain?(recorded: ProfileRecord, signedIn: ProfileRecord): boolean;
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
   *  are rewritten at boot (connection-layer/old-calls.ts). */
  oldCalls?: OldCalls;
  /** The account as a call names it, for a service whose shown names can repeat,
   *  such as two bots of one name. Unique within the service. Absent, it is the
   *  name the profile shows. */
  accountText?(record: ProfileRecord): string | undefined;
  /** What Rome says once an account of the kind is connected. Absent, it says
   *  nothing. Vocabulary: docs/design/connections.md#intro. */
  intro?: ConnectionIntro;
  capabilities: Partial<{
    messaging: MessagingAdapter;
    actor: {
      build(cred: Credential, kit: RuntimeKit): Actor;
    };
  }>;
}
