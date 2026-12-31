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
import type { Community, FinishesOn } from "@rome/api-types/connection-kinds";
import type { Effect, Scope } from "effect";
import type { CredentialRejected, Disconnected } from "./errors.js";
import type { ServiceTool, ToolResult, ServiceClient } from "./service.js";
import type { Message } from "./messaging/message.js";
import type { AccountStatus, AnyMessagingClient } from "./messaging/adapter.js";
import type { Pull } from "./pull.js";

export type ConnectionId = string; // opaque; minted with crypto.randomUUID()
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
  /** Runs one of the tools its adapter names (service.ts). */
  readonly callTool: (
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<ToolResult>;
  /** Runs until the connection gets another client or is closed, and is then
   *  interrupted. */
  readonly followEvents?: ServiceClient["followEvents"];
  /** Reads the tools the service has now (`ServiceClient.listTools`). */
  readonly listTools?: (signal?: AbortSignal) => Promise<readonly ServiceTool[]>;
}

export type GrantState = "unauthorized" | "authorized" | "degraded";

/** A messaging client as its callers see it: receiving is the registry's. */
export type LiveMessagingClient = Omit<AnyMessagingClient, "receive">;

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

/** What people see of an account. A value the service does not give is undefined. */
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

/** What a sign-in gives. */
export interface Access {
  readonly credential: Credential;
  /** The account it reaches. A sign-in fails when its service names accounts and did not
   *  name this one. */
  readonly account: Account;
  /** Nobody signs in to the account: it is Rome's own, as its mail address, or the service
   *  has no sign-in. So Rome holds no second one. */
  readonly noSignIn?: true;
}

/** An account Rome has. The connection layer hands it back whole with each use. One that no
 *  sign-in ever named has no id and goes by the service's name. */
export interface Held extends Access {
  readonly connection: ConnectionId;
  /** It needs a new sign-in. */
  readonly broken: boolean;
  /** The address the person gave, for a service they added. It may hold a key, so only its
   *  host is shown. */
  readonly address?: string;
  /** What the client's `listTools` answered last, for a service whose accounts differ in
   *  tools. The connection layer reads it before it saves a sign-in, and again every hour. */
  readonly tools?: readonly ServiceTool[];
}

/** A live capability can remain unlocked while its provider transport is
 * temporarily impaired (for example, polls that keep failing while
 * the session stays signed in). This is runtime-only health: it must not mutate grant custody or
 * remove the caller-facing capability handle. */
export interface CapabilityDegradation {
  reason: string;
  /** When the runtime expects to retry automatically, if known. */
  retryAt?: string;
}

export type CapabilityStatus =
  | { state: "unlocked"; degradation?: CapabilityDegradation }
  | { state: "needs-auth" }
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
  /** The account it reaches, once a sign-in said it. Kept while broken. */
  readonly account?: Account;
  /** Nobody signs in to the account, so the service has no second one. */
  readonly noSignIn?: true;
  /** What its sign-in allowed, for a service that says. Kept while broken. */
  readonly scopes?: readonly string[];
  /** What Rome can do there, known also while it is broken. */
  readonly tools: readonly ServiceTool[];
  /** Where the service is, for one the person added. */
  readonly host?: string;
  /** When it was made. A disconnect ends it, and connecting again makes another. */
  readonly createdAt: Date;
  grantState(): GrantState;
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
  /** What the live messaging client last read about its account, and nothing
   *  while there is none. */
  accountStatus(): AccountStatus;
  /** Present when the kind keeps mail that Rome can read, also while the connection is
   *  broken. `open` answers null while it is, and when the person did not allow the reading. */
  readonly mail?: { open(): Pull | null };
}

/** A connection with its live clients. A call here asks no approval and checks no
 *  argument, so only the connections read it: others call a tool through `Connections`
 *  (connection-layer/) and talk through Messaging. */
export interface WholeConnection extends Connection {
  /**
   * Runs `call` on the messaging client that is live when the Effect starts, and
   * fails with `AccountNotConnected` when none is. A `CredentialRejected` runs
   * the grant's fault flow before it reaches the caller. Only Messaging
   * (held-messaging.ts) calls it.
   */
  useMessagingClient<A>(
    call: (client: LiveMessagingClient) => Effect.Effect<A, Error>,
  ): Effect.Effect<A, Error>;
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
 *  today only a messaging client keeps. */
export interface PrivateState {
  /** What was last saved, or null. */
  readonly load: Effect.Effect<SecretRecord | null, Error>;
  /** Interrupting it does not wait for the save, which goes on. */
  save(state: SecretRecord): Effect.Effect<void, Error>;
}

/** The runtime services builders need, handed to build(). */
export interface RuntimeKit {
  /** What the capabilities keep for themselves while they run, such as
   *  session keys or a cached key: the grant never changes with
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

/** The chat settings a kind's adapter reads and writes for its own chats,
 *  as in-chat commands do, and tells of the chats it sees. */
export type ChatSettingsPort = ChatSettingsControl & {
  observe?(descriptor: ChatDescriptor): void;
};

/** What code above the connections may know of a service. */
export interface ServiceInfo {
  /** Leads the name of its tools, and never changes, as routines store it. */
  readonly id: string;
  readonly name: string;
  /** One sentence or two in English for agents, connected or not: what Rome can do with it
   *  and what it cannot. The words people read are its `about`. */
  readonly agentSummary: string;
  /** Rome Cloud connects it, so a Rome not linked to Rome Cloud cannot. */
  readonly needsRomeCloud: boolean;
  /** Where connecting it is finished when not every client can: `"web"` when only the
   *  dashboard does, as with a form or Rome's browser; `"computer"` when the dashboard must
   *  be on a device apart from the phone, as with a QR code that the phone scans. The iOS app
   *  neither starts a sign-in it cannot finish nor disconnects what it cannot connect. */
  readonly finishesOn?: FinishesOn;
}
