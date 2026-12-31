// Connection lifecycle registry. Vocabulary: docs/design/connections.md.

import { Cause, Effect, Exit, Fiber, Scope } from "effect";
import type { DrizzleTx } from "../db/index.js";
import type { ConnectOrigin } from "./connect-origins.js";
import { createLogger, type Logger } from "../logger.js";
import { GroupActors } from "./actor/group-actor.js";
import { disconnectOperation } from "./actor/disconnect-operation.js";
import { type RenewalOutcome, renewal } from "./actor/renewal.js";
import { actOf } from "./actor/act.js";
import { accessOf, addressOf } from "./access.js";
import { type MailReader, pullFrom } from "./mail-reader.js";
import type { Pull } from "./pull.js";
import type { ServiceClient } from "./service-adapter.js";
import { receiveOn, type Settled, settled } from "./actor/messaging-client.js";
import { promised } from "./promised.js";
import { isUnconnectedAccount } from "./unconnected-accounts.js";
import { ConnectionStore } from "./connection-store.js";
import { type GrantAccount, type GrantValue, NO_GRANT, type PersistedCredential } from "./grant.js";
import {
  type Action,
  decide,
  type Message as GrantMessage,
  type MachineState,
  type Phase,
  type Reply,
  type Write,
} from "./grant-machine.js";
import {
  accountIn,
  brokenGrant,
  disconnectingGrant,
  givenGrant,
  reachedAccount,
  renewedGrant,
  sameAccount,
} from "./connection.js";
import type { ConnectionEventHandler } from "./events.js";
import type { ConnectionRecord, ConnectionsRepository } from "./repository.js";
import type { Message } from "./messaging/message.js";
import {
  AccountAlreadyConnectedError,
  CredentialRejected,
  Disconnected,
  DuplicateKindConnectionsError,
  GrantNotWanted,
  AccountNotConnected,
} from "./errors.js";
import { DeliveryRefused, RecordingStopped } from "./types.js";
import type {
  Act,
  Actor,
  AuthScheme,
  AuthState,
  Capability,
  CapabilityStatus,
  Connection,
  ConnectionState,
  ConnectionDescriptor,
  ConnectionId,
  Credential,
  GrantName,
  GrantState,
  LiveMessagingClient,
  MailboxContents,
  MailboxDelivery,
  Account,
  ProfileRecord,
  RuntimeKit,
  SecretRecord,
} from "./types.js";
import type {
  AccountStatus,
  AnyMessagingClient,
  MessagingAdapter,
  ReceiveFault,
} from "./messaging/adapter.js";

type CapabilityKind = "messaging" | "actor";

const KIND_OF: Record<Capability, CapabilityKind> = {
  chat: "messaging",
  act: "actor",
};

/** Whether a setup may start, and the connection it grants into when one
 *  exists, or why it may not. */
export type SetupAdmission =
  | { admitted: true }
  | { admitted: false; why: "gone" | "disconnecting" | "stuck" | "held" };

/** What a connection holds of its account. */
export interface HeldGrant {
  readonly connectionId: ConnectionId;
  readonly material: SecretRecord;
  readonly profile: ProfileRecord;
}

/** How {@link ConnectionRegistry.giveGrant} writes. */
export interface GiveGrantOptions {
  /** A participant run in the grant's transaction (an own-account connect's write),
   *  with the connection the grant is written to. */
  inTx?: (tx: DrizzleTx, connectionId: ConnectionId) => void;
  /** Connect a new connection of the connection kind rather than fill its
   *  first one. Only read when no connection id is addressed. A kind that
   *  holds one account takes none while it holds a connection. */
  newConnection?: boolean;
  /** The grant comes from signing in to Rome. A sign-in never disturbs a
   *  connection (docs/adrs/sign-in-links-separate-from-provider-connections.md),
   *  so one that reaches another account grants nothing and leaves the
   *  connection as it is. */
  signIn?: boolean;
  /** Read first in the grant's turn: when it answers false, nothing is
   *  granted and the grant rejects with {@link GrantNotWanted}. A setup's
   *  commit checks here that it was not cancelled. It runs inside the turn,
   *  so it may read and write the database but must call no registry
   *  command, which would wait for the turn it runs in. */
  wanted?: () => boolean | Promise<boolean>;
  /** Where the connect that gives this grant started, read in the grant's
   *  turn and carried by the event it raises. */
  origin?: () => ConnectOrigin | undefined;
}

export interface ConnectionRegistryDeps {
  repository: ConnectionsRepository;
  logger?: Logger;
  /** Injectable clock; defaults to `() => new Date()`. */
  clock?: () => Date;
  /** Backoff bounds for every retry: Disconnected rebuilds, renewals the
   *  platform could not answer, and disconnects whose delete failed. */
  backoff?: { baseMs: number; maxMs: number };
  /** Injectable sleep for Disconnected backoff waits; defaults to real timers. */
  sleep?: (ms: number) => Promise<void>;
  /** Hears every connection event, inside the transaction that raised it. */
  onEvent?: ConnectionEventHandler;
}

const DEFAULT_BACKOFF = { baseMs: 1_000, maxMs: 60_000 };

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Rehydrate a live Credential from a persisted envelope. */
function fromPersisted(persisted: PersistedCredential): Credential {
  const { material, expiresAt, scopes } = persisted;
  return { material: material.record, expiresAt, ...(scopes && { scopes }) };
}

type IngressHandler = Parameters<RuntimeKit["registerIngress"]>[0];
type MailboxReader = Parameters<RuntimeKit["registerMailboxReader"]>[0];

/** Keeps `value` under `key` until the scope closes, unless another took its
 *  place. */
function registered<K, V>(held: Map<K, V>, key: K, value: V) {
  return Effect.acquireRelease(
    Effect.sync(() => void held.set(key, value)),
    () =>
      Effect.sync(() => {
        if (held.get(key) === value) held.delete(key);
      }),
  );
}

/** A capability's live epoch: the built instance plus the runtime-facing
 *  wrapper. The wrapper delegates to a MUTABLE current-instance slot so a
 *  Disconnected backoff rebuild can swap the instance while callers keep the
 *  same handle; a relock (grant change) discards the whole epoch. */
interface Epoch {
  /** The ticket of the credential it was built on: its rejections carry it. */
  readonly token: number;
  /** The credential it was built on, which a backoff rebuild uses again. */
  readonly credential: Credential;
  /** The kit it was built with, which a backoff rebuild gets again. */
  readonly kit: RuntimeKit;
  /** Holds what follows events on the instance. It is closed before the instance is. */
  readonly scope: Scope.Closeable;
  /** The current built instance (swapped by backoff rebuild). */
  instance: AnyMessagingClient | Actor | ServiceClient;
  /** Stops the client's receiving; absent for an actor. */
  stopReceiving?: () => Promise<void>;
  /** True once the epoch has been torn down; wrapper calls then throw. */
  dead: boolean;
  /** Reads the account's mail, once asked for. Null when the person did not allow it. */
  mail?: Pull | null;
  /** In-flight Disconnected backoff generation; cancels superseded loops. */
  backoffGen: number;
  /** Consecutive Disconnected failures in the current backoff run; the
   *  exponent for the wait, reset to 0 after a stable rebuild. */
  disconnectStreak: number;
}

/** `work`, interrupted when the epoch is torn down. It starts at once, so that what it
 *  counts first is counted before the next one asks. */
const whileOpen = <A, E>({ scope }: Epoch, work: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  work.pipe(
    Effect.forkIn(scope, { startImmediately: true }),
    Effect.flatMap((fiber) => Effect.onInterrupt(Fiber.join(fiber), () => Fiber.interrupt(fiber))),
  );

/** Has the service of a disconnecting connection send no more events. */
export type EndEvents = (
  id: ConnectionId,
  followEvents: ServiceClient["followEvents"],
) => Effect.Effect<void>;

/** Per-capability slot on a ConnectionImpl. Holds the current epoch (or null
 *  when locked) and the caller-facing wrapper bound to the mutable slot. */
interface CapabilitySlot {
  readonly cap: Capability;
  readonly kind: CapabilityKind;
  readonly needs: readonly GrantName[];
  epoch: Epoch | null;
}

/** A connection kind as it was registered. */
interface RegisteredDescriptor extends Contracts {
  readonly descriptor: ConnectionDescriptor;
}

/** What a kind implements for a part of Rome above the connections, which declares it. */
interface Contracts {
  /** How Rome talks on the kind's accounts. Absent for a kind with no chats. */
  readonly messaging?: MessagingAdapter;
  readonly mailReader?: MailReader;
}

/** How long a disconnect's operation waits for the transports' drain. It runs
 *  beside the group's mailbox, so nothing else waits for it but the guardian
 *  who disconnects, whose request the iOS and Android apps give up on after
 *  30 s: the drain, the end of its events, three tries of 6 s
 *  (actor/disconnect-operation.ts) and the 1 and 2 s between them end within
 *  29 s. */
const DRAIN_TIMEOUT_MS = 5 * 1000;
/** How long a disconnect waits for the service to stop sending events. */
const END_EVENTS_LIMIT_MS = 3 * 1000;

/** What a guardian's disconnect answers: why the platform may still hold the
 *  access, when taking it back failed. */
type DisconnectOutcome = { notTakenBack?: string };

/** The writes a connection's message may make, by the name its decision
 *  gives. Each writes the store, then brings what memory holds of it in
 *  step; a write that throws changed nothing. */
type Writes = Partial<Record<Write, () => void | Promise<void>>>;

/** Thrown by {@link ConnectionRegistry.ingest} for a connection that has
 *  opened no ingress: it is starting, or it is not running. */
export class IngressUnavailable extends Error {
  constructor(connectionId: string) {
    super(`Ingress is unavailable for connection "${connectionId}"`);
    this.name = "IngressUnavailable";
  }
}

export class ConnectionRegistry {
  private readonly store: ConnectionStore;
  private readonly log: Logger;
  private readonly clock: () => Date;
  private readonly backoff: { baseMs: number; maxMs: number };
  private readonly sleep: (ms: number) => Promise<void>;
  /** Raise a connection event to the subscriber. Called by the Connection,
   *  inside the transaction that saved it. */
  readonly raise: ConnectionEventHandler;

  private readonly descriptors = new Map<string, RegisteredDescriptor>();
  private readonly connections = new Map<ConnectionId, ConnectionImpl>();
  private readonly unlockHandlers: Record<Capability, Array<(conn: Connection) => void>> = {
    chat: [],
    act: [],
  };
  private readonly clientHandlers: Array<(id: ConnectionId) => void> = [];
  private receiver:
    | ((connection: Connection, message: Message) => Effect.Effect<void, Error>)
    | undefined;
  /** @internal */
  endEvents?: EndEvents;
  /** One mailbox per connection group: the kinds that connect one service.
   *  Every change to a connection is a turn of its group's mailbox
   *  (docs/design/connections-state-machine.md). */
  private readonly groups = new GroupActors();
  /** The one counter every ticket comes from. */
  private tickets = 0;
  /** Set by stopAll: commands are refused from then on. */
  private stopping = false;
  private readonly ingressHandlers = new Map<ConnectionId, IngressHandler>();
  private readonly mailboxReaders = new Map<ConnectionId, MailboxReader>();
  private capabilityActivationPaused = false;

  constructor(deps: ConnectionRegistryDeps) {
    this.log = deps.logger ?? createLogger("connections");
    this.store = new ConnectionStore(deps.repository, this.log);
    this.clock = deps.clock ?? (() => new Date());
    this.backoff = deps.backoff ?? DEFAULT_BACKOFF;
    this.sleep = deps.sleep ?? defaultSleep;
    this.raise = deps.onEvent ?? (() => {});
  }

  /** Declare a connection kind, before {@link load}. Only the kind of a service
   *  the person added may come later, as it has no connection to load. Validates
   *  that the connection kind is unique. */
  register(desc: ConnectionDescriptor, contracts: Contracts = {}): void {
    if (this.descriptors.has(desc.connectionKind)) {
      throw new Error(
        `duplicate connection descriptor for connection kind "${desc.connectionKind}"`,
      );
    }
    this.descriptors.set(desc.connectionKind, { ...contracts, descriptor: desc });
  }

  /** Forget a connection kind that has no connection. Its caller makes sure that
   *  no setup of it is running, whose grant would find no kind. The kind's
   *  mailbox stays, so one registered again keeps its order of changes. */
  unregister(connectionKind: string): void {
    if (this.find(connectionKind).length > 0) {
      throw new Error(`connection kind "${connectionKind}" still has a connection`);
    }
    this.descriptors.delete(connectionKind);
  }

  /** True iff a descriptor has been registered for `connectionKind`. Lets callers
   *  skip connection kinds this registry does not know about — e.g. a test that
   *  registers only a subset. */
  isRegistered(connectionKind: string): boolean {
    return this.descriptors.has(connectionKind);
  }

  /** The kind as its service registered it. */
  getDescriptor(connectionKind: string): ConnectionDescriptor | null {
    return this.descriptors.get(connectionKind)?.descriptor ?? null;
  }

  /** How Rome talks on the accounts of a kind, or null for one with no chats
   *  or not registered. */
  messagingOf(connectionKind: string): MessagingAdapter | null {
    return this.descriptors.get(connectionKind)?.messaging ?? null;
  }

  /** Every registered connection kind — the offerable catalog. Lets the connections
   *  API list connection kinds a guardian could connect that have no connection row yet. */
  registeredKinds(): string[] {
    return Array.from(this.descriptors.keys());
  }

  /** Reconstruct every persisted connection at boot. Reads the repository, rebuilds
   *  Connection objects for known connection kinds (unknown connection kinds are logged and
   *  skipped), builds capabilities for grants that are live, and fires
   *  onUnlocked for each. Load reads only the store: an expired credential
   *  loads as authorized, and the renewal pass renews or breaks it. The
   *  listeners of `onCredentialsChanged` are told beside it, and
   *  load never waits for them. */
  async load(options: { deferCapabilities?: boolean } = {}): Promise<void> {
    this.capabilityActivationPaused = options.deferCapabilities ?? false;
    const stored = await this.store.all();
    void this.store.restore(this.descriptors.keys());
    for (const rec of stored) {
      const registered = this.descriptors.get(rec.connectionKind);
      if (!registered) {
        this.log.warn("Skipping connection for unregistered connectionKind", {
          connectionId: rec.id,
          connectionKind: rec.connectionKind,
        });
        continue;
      }
      const conn = new ConnectionImpl(rec, registered, this);
      this.connections.set(rec.id, conn);
      conn.hydrate(rec.grant);
    }
  }

  /** Start every capability hydrated while boot activation was deferred. Boot
   * uses this barrier so no provider transport starts before its boot passes
   * finish. */
  startCapabilities(): void {
    this.capabilityActivationPaused = false;
    for (const connection of this.connections.values()) {
      connection.activateAvailableCapabilities();
    }
  }

  /** Whether Rome is stopping: commands are refused, and a turn starts no
   *  new work. */
  isStopping(): boolean {
    return this.stopping;
  }

  capabilitiesMayActivate(): boolean {
    return !this.capabilityActivationPaused;
  }

  /** Mint a new Connection from a registered descriptor. Persists the record
   *  and makes sure its grant row exists ("unauthorized"). Refuses a connection kind
   *  that already holds a Connection; a grant asked for a new connection
   *  (`giveGrant` with `newConnection`) adds a second. */
  async connect(connectionKind: string, label?: string): Promise<Connection> {
    return this.command(connectionKind, async () => {
      const existing = this.find(connectionKind);
      if (existing.length > 0) {
        throw new DuplicateKindConnectionsError([
          { connectionKind, connectionIds: existing.map((connection) => connection.id) },
        ]);
      }
      return this.mint(connectionKind, label);
    });
  }

  /** Mint another Connection for a connection kind, whether or not it already holds
   *  one, with no grant held yet. Tests use it to stand up several accounts
   *  without driving a setup.
   *  @internal */
  async connectAnother(connectionKind: string, label?: string): Promise<Connection> {
    return this.command(connectionKind, () => this.mint(connectionKind, label));
  }

  private async mint(connectionKind: string, label: string | undefined): Promise<Connection> {
    const registered = this.descriptors.get(connectionKind);
    if (!registered)
      throw new Error(`no registered descriptor for connection kind "${connectionKind}"`);
    const id = crypto.randomUUID();
    const createdAt = this.clock();
    const record = { id, connectionKind, label: label ?? connectionKind, createdAt };
    this.createConnectionWithGrant(record);
    const conn = new ConnectionImpl(record, registered, this);
    this.connections.set(id, conn);
    conn.hydrate(NO_GRANT);
    return conn;
  }

  /** Save a connection that holds no grant yet, in the same transaction seam
   *  as giveGrant(). */
  private createConnectionWithGrant(record: ConnectionRecord): void {
    this.store.transaction((tx) => {
      this.store.save(tx, { ...record, grant: NO_GRANT });
      this.raise(tx, { kind: "connected", connection: record });
    });
  }

  get(id: ConnectionId): Connection {
    const conn = this.connections.get(id);
    if (!conn) throw new Error(`unknown connection "${id}"`);
    return conn;
  }

  all(): Connection[] {
    return Array.from(this.connections.values());
  }

  /** Convenience: every loaded connection of a connection kind. */
  find(connectionKind: string): Connection[] {
    return this.all().filter((c) => c.connectionKind === connectionKind);
  }

  /** What each connection of a kind holds, broken ones and ones being
   *  disconnected included, for a kind that shares something between its
   *  accounts. */
  async grantsOf(connectionKind: string): Promise<HeldGrant[]> {
    const held: HeldGrant[] = [];
    for (const { id } of this.find(connectionKind)) {
      const grant = await this.store.grantOf(id);
      if (!grant?.credential) continue;
      const { material } = fromPersisted(grant.credential);
      held.push({ connectionId: id, material, profile: grant.profile ?? {} });
    }
    return held;
  }

  /** Stop every live capability instance across every connection WITHOUT
   *  deleting connections or touching grant state — the graceful-shutdown
   *  counterpart to the adapter `stop()` loop. Commands are refused from the
   *  start and no capability starts again, nor is one rebuilt after a dropped
   *  connection; events still run. Each messaging client's end is AWAITED,
   *  so a transport that drains asynchronously (grammy's `bot.stop()`) and a
   *  capability's last save of its own state complete before the process
   *  moves on. Then the mailboxes stop, and work running beside them is dropped: a
   *  renewal's answer that comes later is as if none came. The store is
   *  untouched, so the next boot's `load()` rehydrates. */
  async stopAll(): Promise<void> {
    this.stopping = true;
    this.capabilityActivationPaused = true;
    for (const conn of this.connections.values()) await conn.teardownAllAwaiting();
    await this.groups.stop();
    for (const conn of this.connections.values()) conn.stopped();
  }

  /** Stop every capability instance and delete the connection plus its grants,
   *  with no disconnect operation: the boot pass that removes connections no
   *  grant connects, and tests. `opts.inTx` joins the delete's transaction.
   *  The capabilities stop only once it commits. */
  async remove(id: ConnectionId, opts: { inTx?: (tx: DrizzleTx) => void } = {}): Promise<void> {
    const conn = this.connections.get(id);
    if (!conn) throw new Error(`unknown connection "${id}"`);
    await this.command(conn.connectionKind, async () => {
      const current = this.connections.get(id);
      if (!current) throw new Error(`unknown connection "${id}"`);
      this.removeInTurn(current, opts.inTx);
    });
    await this.store.settledFor(conn.connectionKind);
  }

  /** In a turn: delete `current` with no disconnect operation. */
  private removeInTurn(current: ConnectionImpl, inTx?: (tx: DrizzleTx) => void): void {
    const { id } = current;
    this.store.transaction((tx) => {
      this.store.remove(tx, id);
      this.raise(tx, {
        kind: "disconnected",
        connection: { id, connectionKind: current.connectionKind },
      });
      inTx?.(tx);
    });
    current.end();
    this.connections.delete(id);
    this.clientChanged(id);
  }

  /** End a connection, whatever its kind: it stops its capabilities and runs
   *  the kind's disconnect operation, then is deleted. Answers
   *  why the platform may still hold the access, when taking it back failed;
   *  the connection ends either way. A second disconnect while one runs waits
   *  for the same end. `disconnecting` runs in the turn that marks it
   *  disconnecting, such as to end the setups still running on it. */
  async disconnect(
    id: ConnectionId,
    opts: { disconnecting?: () => void } = {},
  ): Promise<DisconnectOutcome> {
    const conn = this.connections.get(id);
    if (!conn) throw new Error(`unknown connection "${id}"`);
    const { connectionKind } = conn;
    // The end is waited for outside the turn, so a second disconnect joins
    // this one.
    const { ended } = await this.command(connectionKind, async () => {
      // A disconnect that ran while this one waited may have removed it.
      const current = this.connections.get(id);
      if (!current) return { ended: Promise.resolve({}) };
      const requested = await current.requestDisconnect();
      opts.disconnecting?.();
      return requested;
    });
    const outcome = await ended;
    await this.store.settledFor(connectionKind);
    return outcome;
  }

  /** The terminal grant write: authorize `grant` with a proven
   *  credential + profile, minting the addressed placeholder connection when it
   *  has no row yet, and running the caller's participant (`opts.inTx` — the
   *  guardian channel mapping) — ALL inside ONE transaction. A participant
   *  failure rolls back the credential AND the mint together, so a failed
   *  grant leaves zero residual state (the partial-write fix).
   *
   *  The adapter is started AFTER the commit, deliberately outside the
   *  transaction (a live socket cannot be rolled back): a start failure is
   *  logged, not fatal — the grant is durably authorized and its mapping
   *  consistent, so reconcile/boot brings the adapter up.
   *
   *  `connectionId` addresses an existing connection (fails if it vanished
   *  mid-setup rather than resurrecting into `find()[0]`); omit it for an
   *  offerable placeholder (reuse the first existing connection of the connection kind,
   *  else mint one), or omit it with `opts.newConnection` to mint a new
   *  connection of the kind. Where the kind holds several accounts, the account the
   *  grant reaches decides over all of these: the connection that has it is fixed, and
   *  an account no connection has gets a new one. So the answer may be another
   *  connection than the one addressed, which then stays as it was. A grant whose
   *  account cannot be read is refused once such a kind has a connection (a
   *  sign-in then grants nothing), unless it addresses one whose own account is
   *  unknown. A sign-in also grants nothing while another kind connects the service.
   *  Refused while the
   *  connection is still disconnecting (a sign-in
   *  then grants nothing and is not refused), and, where the kind holds one
   *  account, when it reaches another than the connection it fills. A connection
   *  holds one grant, so the grant's name changes nothing. */
  async giveGrant(
    connectionKind: string,
    connectionId: ConnectionId | undefined,
    _grant: GrantName,
    credential: Credential,
    profile?: ProfileRecord,
    opts: GiveGrantOptions = {},
  ): Promise<Connection> {
    const conn = await this.command(connectionKind, () =>
      this.giveGrantInTurn(connectionKind, connectionId, credential, profile, opts),
    );
    await this.store.settledFor(connectionKind);
    return conn;
  }

  /** In the turn of a setup's start: whether what it would grant into takes
   *  it. A start by kind connects a new connection, which a kind that holds
   *  one account takes only while it holds none, one being disconnected
   *  included ("held"). A start by id fixes that connection: an account a
   *  disconnect left behind is removed first, so a setup that names it is
   *  refused, and it connects again as a new one; "stuck" when that removal
   *  fails. While Rome stops, no setup starts. */
  async admitSetup(target: {
    connectionKind: string;
    connectionId?: ConnectionId;
  }): Promise<SetupAdmission> {
    if (this.stopping) throw new Error("Rome is stopping, so it changes no connection now.");
    if (!target.connectionId) {
      const held = this.holding(target.connectionKind);
      if (!held) return { admitted: true };
      return { admitted: false, why: held.phase === "disconnecting" ? "disconnecting" : "held" };
    }
    const current = this.connections.get(target.connectionId);
    if (!current) return { admitted: false, why: "gone" };
    if (current.phase === "disconnecting") return { admitted: false, why: "disconnecting" };
    try {
      if (!(await isUnconnectedAccount(this, current))) {
        return { admitted: true };
      }
      this.removeInTurn(current);
    } catch (error) {
      this.log.warn("could not remove a disconnected account before its setup", {
        connectionId: current.id,
        error: errMsg(error),
      });
      return { admitted: false, why: "stuck" };
    }
    return { admitted: false, why: "gone" };
  }

  private groupOf(connectionKind: string): string {
    return this.descriptors.get(connectionKind)?.descriptor.serviceId ?? connectionKind;
  }

  /** Run `work` as a turn of the mailbox of `connectionKind`'s group, once
   *  every turn posted before it has finished. */
  inGroup<T>(connectionKind: string, work: () => Promise<T>): Promise<T> {
    return this.groups.of(this.groupOf(connectionKind)).turn(work);
  }

  /** Run `work` beside the mailbox of `connectionKind`'s group. */
  besideGroup(connectionKind: string, work: Effect.Effect<void>): Promise<void> {
    return this.groups.of(this.groupOf(connectionKind)).spawn(work);
  }

  /** A guardian's or a setup's command, as a turn: refused once Rome stops. */
  private command<T>(connectionKind: string, work: () => Promise<T>): Promise<T> {
    return this.inGroup(connectionKind, async () => {
      if (this.stopping) throw new Error("Rome is stopping, so it changes no connection now.");
      return work();
    });
  }

  /** A new ticket from the one counter. */
  readonly issueTicket = (): number => ++this.tickets;

  /** Forget `conn` once its delete is saved. */
  forget(conn: ConnectionImpl): void {
    if (this.connections.get(conn.id) !== conn) return;
    this.connections.delete(conn.id);
    // One whose sign-in was broken had no client to end.
    this.clientChanged(conn.id);
  }

  /** The connection that keeps `connectionKind` from taking a new one: any
   *  it holds, one being disconnected included, when the kind's account is
   *  Rome's own. */
  private holding(connectionKind: string): ConnectionImpl | undefined {
    if (this.descriptors.get(connectionKind)?.descriptor.romesOwnAccount !== true) return undefined;
    return (this.find(connectionKind) as ConnectionImpl[]).find(
      (conn) => conn.phase !== "unauthorized",
    );
  }

  /** The Connection a placeholder grant fills: the connection kind's own, unless
   *  that is an account a failed removal left behind, which a connecting
   *  account must not inherit, so a fresh one is minted beside it. */
  private async placeholderTarget(connectionKind: string): Promise<ConnectionImpl | undefined> {
    const conn = this.find(connectionKind)[0] as ConnectionImpl | undefined;
    return conn && !(await isUnconnectedAccount(this, conn)) ? conn : undefined;
  }

  private async giveGrantInTurn(
    connectionKind: string,
    connectionId: ConnectionId | undefined,
    credential: Credential,
    profile: ProfileRecord | undefined,
    opts: GiveGrantOptions,
  ): Promise<Connection> {
    if (opts.wanted && !(await opts.wanted())) throw new GrantNotWanted();
    const registered = this.descriptors.get(connectionKind);
    const label = (kind: string) => this.descriptors.get(kind)?.descriptor.label ?? kind;
    // A sign-in to Rome connects a service only while it has no connection, by any kind.
    const service = registered?.descriptor.serviceId;
    const beside = [...this.connections.values()].find(
      (other) =>
        service !== undefined &&
        other.connectionKind !== connectionKind &&
        other.phase !== "unauthorized" &&
        this.descriptors.get(other.connectionKind)?.descriptor.serviceId === service,
    );
    if (opts.signIn && beside) return beside;
    const beingDisconnected = new Error(
      `${label(connectionKind)} is being disconnected. Connect it again once that finishes.`,
    );
    const held = !connectionId && opts.newConnection ? this.holding(connectionKind) : undefined;
    if (held?.phase === "disconnecting") throw beingDisconnected;
    if (held) {
      throw new Error(
        `This Rome already has a ${label(connectionKind)} connection. Fix it, or disconnect it first.`,
      );
    }
    let conn: ConnectionImpl | undefined = connectionId
      ? this.connections.get(connectionId)
      : opts.newConnection
        ? undefined
        : await this.placeholderTarget(connectionKind);
    if (connectionId && !conn) {
      throw new Error(`Connection "${connectionId}" no longer exists; setup cannot grant.`);
    }
    const account =
      registered && profile !== undefined ? accountIn(registered.descriptor, profile) : undefined;
    const reaches = reachedAccount(connectionKind, { state: "authorized", profile, account });
    // A grant whose account is unknown may belong to any account of the kind, or
    // be one more. Only a connection addressed by id whose own
    // account is unknown too can take it.
    if (registered?.descriptor.accountIdOf && !registered.descriptor.romesOwnAccount && !reaches) {
      const connected = (this.find(connectionKind) as ConnectionImpl[]).find(
        (other) => other.phase !== "unauthorized",
      );
      const nothingToMatch =
        connectionId &&
        conn &&
        !reachedAccount(connectionKind, (await this.store.grantOf(conn.id)) ?? NO_GRANT);
      if (connected && !nothingToMatch) {
        if (opts.signIn) return connected;
        throw new Error(
          `Rome could not tell which ${label(connectionKind)} account signed in, so nothing changed. Connect it again.`,
        );
      }
    }
    // A connection's account never changes (docs/design/connections.md).
    if (registered && reaches) {
      const { descriptor } = registered;
      const held =
        conn && reachedAccount(connectionKind, (await this.store.grantOf(conn.id)) ?? NO_GRANT);
      if (!held || !sameAccount(held, reaches)) {
        const known =
          (await this.ofKindReaching(connectionKind, reaches)) ??
          (await this.knownAgain(descriptor, conn, profile));
        if (known) conn = known;
        else if (conn && held) {
          if (opts.signIn) return conn;
          if (descriptor.romesOwnAccount) {
            throw new Error(
              `${label(connectionKind)} is connected to another account. Disconnect it in Settings → Connections first, then connect this account.`,
            );
          }
          conn = undefined;
        }
      }
    }
    const minting = !conn;
    if (minting && !registered) {
      throw new Error(`no registered descriptor for connection kind "${connectionKind}"`);
    }

    const id = conn?.id ?? crypto.randomUUID();
    if (registered && reaches) {
      await this.refuseAccountHeldElsewhere(registered.descriptor, id, reaches);
    }
    const createdAt = this.clock();
    const grantValue = givenGrant(
      this.now(),
      credential,
      crypto.randomUUID(),
      profile,
      account,
      reaches,
    );
    const record: ConnectionRecord = conn?.record ?? {
      id,
      connectionKind,
      label: connectionKind,
      createdAt,
    };

    // One transaction spanning every durable write of the grant: mint (if a
    // placeholder), the credential/profile, and the caller's participant.
    const origin = opts.origin?.();
    const from = origin ? { origin } : {};
    const said = { profile, account, reaches };
    const write = (tx: DrizzleTx) => {
      this.store.save(tx, { ...record, grant: grantValue });
      this.raise(
        tx,
        minting
          ? { kind: "connected", connection: record, ...said, granted: true, ...from }
          : { kind: "fixed", connection: { id, connectionKind }, ...said, ...from },
      );
      opts.inTx?.(tx, id);
    };
    const target = conn ?? new ConnectionImpl(record, registered!, this);
    // A minted connection is listed before its capabilities start, so an
    // onUnlocked handler finds it.
    if (minting) this.connections.set(id, target);
    let reply: Reply;
    try {
      reply = await target.grant(credential, grantValue, () => this.store.transaction(write));
    } catch (err) {
      if (minting) this.connections.delete(id);
      throw err;
    }
    if (reply === "refused-disconnecting") {
      // A sign-in to Rome never disturbs a connection, so it grants nothing.
      if (opts.signIn) return target;
      throw beingDisconnected;
    }
    return target;
  }

  /** Throws AccountAlreadyConnectedError when another Connection, of any kind,
   *  holds a grant in any state but "unauthorized" that reaches `account`. In
   *  the group's turn no grant of this kind can fill
   *  another Connection between this read and the caller's write. A grant of
   *  another kind on the same platform can, and the store's unique index on
   *  the account refuses the later write. */
  private async refuseAccountHeldElsewhere(
    descriptor: ConnectionDescriptor,
    connectionId: ConnectionId,
    account: GrantAccount,
  ): Promise<void> {
    const other = await this.reaching(account, connectionId);
    if (other) {
      throw new AccountAlreadyConnectedError(descriptor.connectionKind, account.accountId, other);
    }
  }

  /** The connection of `connectionKind` that reaches `account`. */
  private async ofKindReaching(
    connectionKind: string,
    account: GrantAccount,
  ): Promise<ConnectionImpl | undefined> {
    const id = await this.reaching(account);
    const conn = id === null ? undefined : this.connections.get(id);
    return conn?.connectionKind === connectionKind ? conn : undefined;
  }

  /** The connection whose account the kind knows again as the one `profile` names
   *  (`knowsAgain`), `first` before any other. */
  private async knownAgain(
    { connectionKind, knowsAgain }: ConnectionDescriptor,
    first: ConnectionImpl | undefined,
    profile: ProfileRecord = {},
  ): Promise<ConnectionImpl | undefined> {
    if (!knowsAgain) return undefined;
    const others = (this.find(connectionKind) as ConnectionImpl[]).filter((conn) => conn !== first);
    for (const conn of first ? [first, ...others] : others) {
      const grant = await this.store.grantOf(conn.id);
      if (!grant?.profile || grant.state === "unauthorized") continue;
      if (knowsAgain(grant.profile, profile)) return conn;
    }
    return undefined;
  }

  /** The Connection, of any kind and other than `exceptId`, that reaches `account`. */
  private async reaching(
    account: GrantAccount,
    exceptId: ConnectionId = "",
  ): Promise<ConnectionId | null> {
    return (
      (await this.store.reaching(account, exceptId)) ??
      (await this.unrecordedReaching(account, exceptId))
    );
  }

  /** The Connection, other than `exceptId`, whose held grant reaches no
   *  account but names `account`. The boot pass leaves such a
   *  grant when an older connection reached the same account, and it still
   *  reaches that account once the older one is disconnected. */
  private async unrecordedReaching(
    account: GrantAccount,
    exceptId: ConnectionId,
  ): Promise<ConnectionId | null> {
    for (const record of await this.store.heldWithoutAccount(exceptId)) {
      const kind = this.connections.get(record.custody)?.connectionKind;
      const held = kind ? reachedAccount(kind, record) : undefined;
      if (held && sameAccount(held, account)) {
        return record.custody;
      }
    }
    return null;
  }

  /** Renew every authorized credential that expires within `withinMs`, before it
   *  lapses. A credential nothing reports as rejected (an OAuth token a separate
   *  process reads from its token file) never reaches the fault-driven renew, so
   *  without this it would expire in place. Each connection hears a tick in its
   *  group's turn and renews beside the mailbox; this settles once every
   *  renewal it started is answered. One failure never stops the others. */
  async renewExpiring(withinMs: number): Promise<void> {
    const deadline = this.now().getTime() + withinMs;
    await Promise.all(
      [...this.connections.values()].map(async (conn) => {
        try {
          const { renewing } = await this.inGroup(conn.connectionKind, () => conn.tick(deadline));
          await renewing;
        } catch (err) {
          if (this.stopping) return;
          this.log.error("expiring-credential renewal failed", {
            connectionId: conn.id,
            error: errMsg(err),
          });
        }
      }),
    );
  }

  /** Register an unlock handler. Fires immediately for every already-unlocked
   *  connection, then for every future unlock epoch (connect, load,
   *  grant, fix after degrade).
   *
   *  For a fresh unlock epoch the registry fires onUnlocked before the
   *  capability's stream starts, so what a caller sets up synchronously inside
   *  the callback is there for the epoch's first message. The instance exists by
   *  then, so a send inside the callback works. */
  onUnlocked(cap: Capability, handler: (conn: Connection) => void): void {
    this.unlockHandlers[cap].push(handler);
    for (const conn of this.connections.values()) {
      if (conn.isUnlocked(cap)) this.fireOne(cap, handler, conn);
    }
  }

  /** Gives every message of every connection to `receive`, a chat's in order. A
   *  second call replaces the first. */
  receiveAll(
    receive: (connection: Connection, message: Message) => Effect.Effect<void, Error>,
  ): void {
    this.receiver = receive;
  }

  /** Settles once whoever receives accepted `message`. */
  async received(connection: Connection, message: Message): Promise<void> {
    if (this.receiver) await settled(this.receiver(connection, message));
  }

  /** Calls `heard`, once at a time, after a credential of a connection of `kinds` that was
   *  given, changed or ended is saved, and at {@link load}. The caller of a grant or a
   *  disconnect waits for it. */
  onCredentialsChanged(kinds: ReadonlySet<string>, heard: () => Promise<void>): void {
    this.store.onCredentialsChanged(kinds, heard);
  }

  /** Hears of a connection each time what it acts through is replaced or ends. */
  onClientChange(handler: (id: ConnectionId) => void): void {
    this.clientHandlers.push(handler);
  }

  clientChanged(id: ConnectionId): void {
    for (const handler of this.clientHandlers) handler(id);
  }

  /** Runs `end` in each disconnect, before the access is taken back, on a client of
   *  its own. It is interrupted when it takes too long. */
  onDisconnect(end: EndEvents): void {
    this.endEvents = end;
  }

  registerIngress(
    connectionId: ConnectionId,
    handler: IngressHandler,
  ): Effect.Effect<void, never, Scope.Scope> {
    return registered(this.ingressHandlers, connectionId, handler);
  }

  registerMailboxReader(
    connectionId: ConnectionId,
    read: MailboxReader,
  ): Effect.Effect<void, never, Scope.Scope> {
    return registered(this.mailboxReaders, connectionId, read);
  }

  /**
   * Hands a mailbox request to connection `connectionId`'s reader, and takes
   * what it holds (ConnectionImpl.takeFromMailbox). Null when the connection
   * reads no mailbox requests, so its ingress takes them instead. Throws
   * {@link IngressUnavailable} while the connection has no live client.
   */
  async receive(
    connectionId: ConnectionId,
    request: MailboxDelivery,
  ): Promise<"taken" | "rejected" | "not_yet" | "not_mine" | null> {
    const read = this.mailboxReaders.get(connectionId);
    if (!read) return null;
    const conn = this.connections.get(connectionId);
    if (!conn) throw new IngressUnavailable(connectionId);
    const contents = await settled(read(request));
    if (typeof contents === "string") return contents;
    return conn.takeFromMailbox(contents);
  }

  async ingest(connectionId: ConnectionId, input: unknown): Promise<unknown> {
    const handler = this.ingressHandlers.get(connectionId);
    if (!handler) throw new IngressUnavailable(connectionId);
    return settled(handler(input));
  }

  /** Fire every registered handler for a capability's fresh unlock epoch. */
  fireUnlock(cap: Capability, conn: Connection): void {
    for (const handler of this.unlockHandlers[cap]) this.fireOne(cap, handler, conn);
  }

  private fireOne(cap: Capability, handler: (conn: Connection) => void, conn: Connection): void {
    try {
      handler(conn);
    } catch (err) {
      this.log.error("onUnlocked handler threw", {
        capability: cap,
        connectionId: conn.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** The grant connection `id` holds, or null when Rome holds no
   *  connection `id`. */
  grantOf(id: ConnectionId): Promise<GrantValue | null> {
    return this.store.grantOf(id);
  }

  /** The store a Connection saves itself to.
   *  @internal */
  getRepository(): ConnectionStore {
    return this.store;
  }
  getLogger(): Logger {
    return this.log;
  }
  now(): Date {
    return this.clock();
  }
  getBackoff(): { baseMs: number; maxMs: number } {
    return this.backoff;
  }
  doSleep(ms: number): Promise<void> {
    return this.sleep(ms);
  }
}

/**
 * One connection instance. Owns its grant's state machine, the capability
 * slots (grant epochs), and the AuthState surface. Every change to its grant
 * is a turn of its group's mailbox: {@link handle} decides with `decide()`,
 * writes the store, then moves to the next state and runs the decision's
 * actions. Work that waits on a platform runs beside the mailbox and posts its
 * result back with the ticket it was started with.
 */
class ConnectionImpl implements Connection {
  readonly auth: AuthState;

  /** The grant's state and the tickets of the work it waits for. */
  private machine: MachineState = { phase: "unauthorized" };
  /** The credential in use, while the grant is working or renewing. */
  private cred: Credential | undefined;
  /** The grant held, which the capabilities' own state belongs to. */
  private grantEpoch: string | null = null;
  profile: ProfileRecord = {};
  account: Account | undefined;
  scopes: readonly string[] | undefined;
  /** Those waiting for the disconnect running to be deleted. */
  private ending: Waiters<DisconnectOutcome> | undefined;
  /** How many times the disconnect running has started. */
  private disconnectTries = 0;
  // The last mailbox delivery of each chat, so the next waits for it.
  private readonly chatDeliveries = new Map<string, Promise<void>>();
  /** The stop() drains of transports torn down without waiting. */
  private readonly retiring = new Set<Promise<void>>();

  private readonly slots = new Map<Capability, CapabilitySlot>();

  readonly id: ConnectionId;
  readonly connectionKind: string;
  readonly label: string;
  readonly createdAt: Date;
  readonly descriptor: ConnectionDescriptor;
  readonly mail?: Connection["mail"];
  private readonly messaging: MessagingAdapter | undefined;

  constructor(
    /** What this connection is apart from its grant, as it is kept. */
    readonly record: ConnectionRecord,
    { descriptor, messaging, mailReader }: RegisteredDescriptor,
    private readonly registry: ConnectionRegistry,
  ) {
    this.descriptor = descriptor;
    this.messaging = messaging;
    if (mailReader) this.mail = { open: () => this.openMail(mailReader) };
    this.id = record.id;
    this.connectionKind = record.connectionKind;
    this.label = record.label;
    this.createdAt = record.createdAt;
    for (const cap of ["chat", "act"] as const) {
      const kind = KIND_OF[cap];
      const has =
        kind === "messaging" ? messaging : (descriptor.capabilities?.actor ?? descriptor.adapter);
      if (!has) continue;
      this.slots.set(cap, {
        cap,
        kind,
        needs: [descriptor.grant],
        epoch: null,
      });
    }
    this.auth = new AuthStateImpl(this);
  }

  private get store(): ConnectionStore {
    return this.registry.getRepository();
  }

  /** Replace the kept grant with `next` of it, read and saved in one
   *  transaction. */
  private replaceGrant(
    next: (current: GrantValue) => GrantValue,
    inTx?: (tx: DrizzleTx) => void,
  ): Promise<void> {
    return this.store.update(
      this.id,
      (current) => ({ ...current, grant: next(current.grant) }),
      inTx,
    );
  }
  private get log(): Logger {
    return this.registry.getLogger();
  }

  /** Where the grant is. */
  get phase(): Phase {
    return this.machine.phase;
  }

  /** Take `rec`, the grant as it is kept, rehydrate its live credential
   *  as it is, even an expired one, then build every currently-unlocked
   *  capability and fire onUnlocked, as the table's boot says. Runs at
   *  connect() (no grant held) and at load(). */
  hydrate(rec: GrantValue): void {
    this.profile = rec.profile ?? {};
    this.account = rec.account;
    this.scopes = rec.credential?.scopes;
    if (rec.state === "authorized" && rec.credential) {
      // An expired credential loads as it is: load reads only the store, and
      // the renewal pass that starts at boot renews it.
      this.cred = fromPersisted(rec.credential);
      this.grantEpoch = rec.grantEpoch ?? null;
      this.machine = { phase: "working", credential: this.registry.issueTicket() };
    } else if (rec.state === "unauthorized") {
      this.machine = { phase: "unauthorized" };
    } else if (rec.state === "disconnecting") {
      // A disconnect a stop cut short: boot runs its operation again, and a
      // guardian's disconnect meanwhile waits for the same end.
      this.machine = { phase: "disconnecting" };
      this.ending = new Waiters();
      this.disconnectTries = 0;
    } else {
      // Degraded, or authorized without a credential, which only a bug keeps.
      this.machine = { phase: "broken" };
    }
    // Boot is a message of the table like any other; it writes nothing.
    const decision = decide(this.machine, { type: "boot" }, this.registry.issueTicket);
    this.enter(decision.next);
    this.run(decision.actions);
  }

  activateAvailableCapabilities(): void {
    if (!this.registry.capabilitiesMayActivate()) return;
    for (const slot of this.slots.values()) {
      if (this.unlocked() && !slot.epoch) this.buildEpoch(slot, /* fire */ true);
    }
  }

  /** In a turn: what the grant does with `message`. The decision's write
   *  comes first; only once it is saved does the grant move to the next state
   *  and run the actions. A write that fails moves it to the decision's
   *  state for that case, runs that case's actions, and throws. Answers the
   *  reply, and the renewal it started, which settles once answered. */
  private async handle(
    message: GrantMessage,
    writes: Writes = {},
  ): Promise<{ reply: Reply; renewing?: Promise<void> }> {
    const decision = decide(this.machine, message, this.registry.issueTicket);
    if (decision.write) {
      const write = writes[decision.write];
      try {
        if (!write) throw new Error(`no ${decision.write} write for ${message.type}`);
        await write();
      } catch (err) {
        this.enter(decision.onWriteFailed ?? this.machine);
        this.run(decision.afterWriteFailed ?? []);
        throw err;
      }
    }
    this.enter(decision.next);
    return { reply: decision.reply, renewing: this.run(decision.actions) };
  }

  private enter(next: MachineState): void {
    if (next.phase === "disconnecting" && this.machine.phase !== "disconnecting") {
      this.ending = new Waiters();
      this.disconnectTries = 0;
    }
    this.machine = next;
    if (next.phase !== "working" && next.phase !== "renewing") this.cred = undefined;
  }

  /** Runs `actions` in order. An action that throws is logged: the state it
   *  follows is saved, and boot brings its capabilities up again. While Rome
   *  stops, only stopping runs: work started then would outlive the mailbox,
   *  and the next boot starts what the saved state needs. */
  private run(actions: readonly Action[]): Promise<void> | undefined {
    let renewing: Promise<void> | undefined;
    for (const action of actions) {
      if (this.registry.isStopping() && action.type !== "stop-capabilities") continue;
      try {
        if (action.type === "start-capabilities") this.reconcile();
        else if (action.type === "activate-capabilities") this.activateAvailableCapabilities();
        else if (action.type === "stop-capabilities") this.teardownAll();
        else if (action.type === "start-renewal") renewing = this.startRenewal(action.ticket);
        else this.startDisconnect(action.ticket);
      } catch (err) {
        this.log.error("connection action failed", {
          connectionId: this.id,
          action: action.type,
          error: errMsg(err),
        });
      }
    }
    return renewing;
  }

  /** In a turn: grant `credential` as the given grant, saved by
   *  `save`. */
  async grant(credential: Credential, grant: GrantValue, save: () => void): Promise<Reply> {
    const { reply } = await this.handle(
      { type: "grant" },
      {
        "save-credential": () => {
          save();
          this.cred = credential;
          this.grantEpoch = grant.grantEpoch ?? null;
          this.profile = grant.profile ?? {};
          this.account = grant.account;
          this.scopes = credential.scopes;
        },
      },
    );
    return reply;
  }

  /** In a turn: the timed check, renewing a credential that expires by
   *  `deadline`. */
  async tick(deadline: number): Promise<{ renewing?: Promise<void> }> {
    const expires = this.cred?.expiresAt;
    const due = expires !== undefined && expires !== "never" && expires.getTime() <= deadline;
    const { renewing } = await this.handle({ type: "tick", due });
    return { renewing };
  }

  /** In a turn: the guardian disconnects. Answers the end to wait for
   *  outside the turn. */
  async requestDisconnect(): Promise<{ ended: Promise<DisconnectOutcome> }> {
    await this.handle(
      { type: "disconnect" },
      { "save-disconnecting": () => this.replaceGrant(disconnectingGrant) },
    );
    return { ended: this.ending?.promise ?? Promise.resolve({}) };
  }

  /** In a turn: the connection is removed with no disconnect operation
   *  (remove()). Its capabilities stop, and whatever it
   *  waits for is dropped when it comes. */
  end(): void {
    this.enter({ phase: "unauthorized" });
    this.teardownAll();
    this.ending?.settle({});
  }

  /** Rome stopped: whoever waits for a disconnect hears that it did not
   *  finish. The store keeps the connection as it was. */
  stopped(): void {
    this.ending?.fail(new Error("Rome stopped before the disconnect finished."));
  }

  /** Renew the credential in use beside the mailbox, then post the answer
   *  with `ticket`. Settles once the answer's turn has run. */
  private startRenewal(ticket: number): Promise<void> {
    const cred = this.cred;
    const access = accessOf(this.descriptor);
    if (!cred) throw new Error("renewal started with no credential in use");
    const answer = (outcome: RenewalOutcome) =>
      this.registry
        .inGroup(this.connectionKind, () => this.answerRenewal(ticket, outcome))
        .catch((err: unknown) => {
          this.log.error("renewal answer was not saved", {
            connectionId: this.id,
            error: errMsg(err),
          });
        });
    return this.registry
      .besideGroup(
        this.connectionKind,
        Effect.flatMap(
          renewal(
            () => access.renewAccess(cred, this.profile),
            this.registry.getBackoff().baseMs,
            () => this.machine.renewal === ticket,
          ),
          (outcome) => Effect.promise(() => answer(outcome)),
        ),
      )
      .catch(() => {});
  }

  /** In a turn: the answer of the renewal `ticket`. */
  private async answerRenewal(ticket: number, outcome: RenewalOutcome): Promise<void> {
    if (outcome.answer !== "renewed") {
      this.log.warn(`renewal ${outcome.answer}`, {
        connectionId: this.id,
        reason: outcome.reason,
      });
    }
    await this.handle(
      { type: "renewal-answer", ticket, answer: outcome.answer },
      {
        "save-credential": async () => {
          if (outcome.answer !== "renewed") return;
          const now = this.registry.now();
          await this.replaceGrant((current) => renewedGrant(current, outcome.credential, now));
          this.scopes = outcome.credential.scopes ?? this.scopes;
          this.cred = { ...outcome.credential, ...(this.scopes && { scopes: this.scopes }) };
        },
        "save-broken": async () => {
          const reason = `renewal refused: ${outcome.answer === "refused" ? outcome.reason : ""}`;
          const now = this.registry.now();
          const connection = { id: this.id, connectionKind: this.connectionKind };
          await this.replaceGrant(
            (current) => brokenGrant(current, reason, now),
            (tx) => this.registry.raise(tx, { kind: "broken", connection, reason }),
          );
          this.log.warn("grant degraded", { connectionId: this.id, reason });
        },
      },
    );
  }

  /** A capability built on the credential `ticket` was told the platform
   *  rejected it. */
  private reportRejected(ticket: number): void {
    void this.registry
      .inGroup(this.connectionKind, () => this.handle({ type: "rejected", ticket }))
      .catch((err: unknown) => {
        this.log.debug("rejection not handled", { connectionId: this.id, error: errMsg(err) });
      });
  }

  /** Run the kind's disconnect operation beside the mailbox, then post that
   *  it is done with `ticket`. A rerun, after a delete that failed, waits
   *  first. */
  private startDisconnect(ticket: number): void {
    const tries = ++this.disconnectTries;
    const backoff = this.registry.getBackoff();
    const waitMs = tries === 1 ? 0 : Math.min(backoff.baseMs * 2 ** (tries - 2), backoff.maxMs);
    const done = (notTakenBack: string | null) =>
      this.registry
        .inGroup(this.connectionKind, () =>
          this.handle(
            { type: "disconnect-done", ticket },
            { delete: () => this.deleteDisconnected(notTakenBack) },
          ),
        )
        .catch((err: unknown) => {
          this.log.error("could not delete a disconnected connection; disconnecting again", {
            connectionId: this.id,
            error: errMsg(err),
          });
        });
    void this.registry
      .besideGroup(
        this.connectionKind,
        Effect.andThen(
          Effect.sleep(waitMs),
          Effect.flatMap(this.disconnectOperation(), (notTakenBack) =>
            Effect.promise(() => done(notTakenBack)),
          ),
        ),
      )
      .catch(() => {});
  }

  /** The delete that ends a disconnect. Those waiting hear `notTakenBack`
   *  once it is saved, and the failure when it is not. */
  private deleteDisconnected(notTakenBack: string | null): void {
    const connection = { id: this.id, connectionKind: this.connectionKind };
    try {
      this.store.transaction((tx) => {
        this.store.remove(tx, this.id);
        this.registry.raise(tx, { kind: "disconnected", connection });
      });
    } catch (err) {
      this.ending?.fail(err);
      this.ending = new Waiters();
      throw err;
    }
    this.registry.forget(this);
    this.ending?.settle(notTakenBack === null ? {} : { notTakenBack });
  }

  /** The kind's disconnect operation: once its transports have drained (at
   *  most {@link DRAIN_TIMEOUT_MS}) and the service sends no more events, it takes back at the platform what
   *  the grant gave, in a limited number of tries. What that covers past
   *  Rome, such as a token a renewal still running mints, is the kind's
   *  business: a gateway may let go of every token it gave this instance.
   *  Answers why the last try failed, or null. */
  private disconnectOperation(): Effect.Effect<string | null> {
    const { revokeAccess } = accessOf(this.descriptor);
    if (!revokeAccess && !this.descriptor.adapter) return Effect.succeed(null);
    const drained = Effect.promise(async () => {
      if (!(await within(Promise.all([...this.retiring]), DRAIN_TIMEOUT_MS))) {
        this.log.warn("a transport did not stop in time; taking back access anyway", {
          connectionId: this.id,
        });
      }
    });
    const ended = Effect.andThen(drained, this.endEvents());
    if (!revokeAccess) return Effect.as(ended, null);
    const takeBack = Effect.gen({ self: this }, function* () {
      const held = yield* Effect.promise(() => this.store.grantOf(this.id));
      if (!held?.credential) return;
      yield* revokeAccess(fromPersisted(held.credential), held.profile ?? {});
    });
    return Effect.andThen(
      ended,
      disconnectOperation(takeBack, this.registry.getBackoff().baseMs, (reason) =>
        this.log.warn("could not take back access at the platform on disconnect", {
          connectionId: this.id,
          error: reason,
        }),
      ),
    );
  }

  /** Has the service send no more events, while there is still a credential to ask it with. */
  private endEvents(): Effect.Effect<void> {
    const end = this.registry.endEvents;
    const { descriptor } = this;
    if (!end || !descriptor.adapter) return Effect.void;
    const { adapter } = descriptor;
    return Effect.gen({ self: this }, function* () {
      const held = yield* Effect.promise(() => this.store.grantOf(this.id));
      if (!held?.credential) return;
      const credential = fromPersisted(held.credential);
      const address = addressOf(descriptor, held.profile ?? {});
      yield* end(this.id, (ask) =>
        Effect.acquireUseRelease(
          Effect.sync(() => adapter.createClient(address, credential, this.id)),
          (client) => client.followEvents(ask),
          (client) => client.close,
        ),
      );
    }).pipe(
      Effect.timeoutOption(END_EVENTS_LIMIT_MS),
      Effect.catchCause((cause) =>
        Effect.sync(() =>
          this.log.warn("could not end the events of a disconnected connection", {
            connectionId: this.id,
            error: errMsg(Cause.squash(cause)),
          }),
        ),
      ),
    );
  }

  /** The grant's state as the API reads it. */
  private grantState(): GrantState {
    if (this.machine.phase === "working" || this.machine.phase === "renewing") return "authorized";
    return this.machine.phase === "broken" ? "degraded" : "unauthorized";
  }

  /** Whether every implemented capability should be live: the grant is authorized. */
  private unlocked(): boolean {
    return this.grantState() === "authorized";
  }

  isUnlocked(cap: Capability): boolean {
    const slot = this.slots.get(cap);
    return slot ? slot.epoch !== null : false;
  }

  state(): ConnectionState | null {
    const states = Object.values(this.grants());
    if (states.includes("degraded")) return "broken";
    return states.every((state) => state === "authorized") ? "working" : null;
  }

  status(): Record<Capability, CapabilityStatus> {
    return {
      chat: this.capStatus("chat"),
      act: this.capStatus("act"),
    };
  }

  private capStatus(cap: Capability): CapabilityStatus {
    const slot = this.slots.get(cap);
    if (!slot) return { state: "unsupported" };
    const missing = this.grantState() === "authorized" ? [] : [...slot.needs];
    if (missing.length > 0) return { state: "needs-auth", missingGrants: missing };
    if (cap === "chat" && slot.epoch) {
      const degradation = (slot.epoch.instance as AnyMessagingClient).status?.degradation?.();
      if (degradation) return { state: "unlocked", degradation };
    }
    return { state: "unlocked" };
  }

  accountStatus(): AccountStatus {
    const instance = this.slots.get("chat")?.epoch?.instance as AnyMessagingClient | undefined;
    return instance?.status ?? {};
  }

  useMessagingClient<A>(
    call: (client: LiveMessagingClient) => Effect.Effect<A, Error>,
  ): Effect.Effect<A, Error> {
    return Effect.suspend((): Effect.Effect<A, Error> => {
      const slot = this.slots.get("chat");
      const epoch = slot?.epoch;
      if (!slot || !epoch) return Effect.fail(new AccountNotConnected(this.connectionKind));
      return Effect.suspend(() => call(epoch.instance as AnyMessagingClient)).pipe(
        Effect.tapCause((cause) =>
          Effect.sync(() => this.handleThrownFault(slot, Cause.squash(cause), epoch)),
        ),
      );
    });
  }

  get act(): Act | null {
    const slot = this.slots.get("act");
    if (!slot || !slot.epoch) return null;
    return this.actWrapper(slot, slot.epoch);
  }

  private openMail(reader: MailReader): Pull | null {
    const slot = this.slots.get("act");
    const epoch = slot?.epoch;
    if (!slot || !epoch) return null;
    if (epoch.mail === undefined) {
      const puller = reader.open({ connection: this.id, credential: epoch.credential });
      // In the epoch's scope, so no mail arrives after a disconnect.
      epoch.mail =
        puller &&
        pullFrom(puller, (request, signal) =>
          this.guarded(slot, epoch, () => settled(whileOpen(epoch, request), signal)),
        );
    }
    return epoch.mail;
  }

  /** Runs `call` on a live epoch, and breaks or renews the grant when it was refused. */
  private async guarded<T>(slot: CapabilitySlot, epoch: Epoch, call: () => Promise<T>): Promise<T> {
    this.assertLive(epoch);
    try {
      return await call();
    } catch (err) {
      this.handleThrownFault(slot, err, epoch);
      throw err;
    }
  }

  private actWrapper(slot: CapabilitySlot, epoch: Epoch): Act {
    // A round with the service ends before the client closes.
    const following = <A, E>(follow: Effect.Effect<A, E>) =>
      whileOpen(
        epoch,
        Effect.tapError(follow, (err) =>
          Effect.sync(() => this.handleThrownFault(slot, err, epoch)),
        ),
      );
    return actOf(epoch.instance as Actor, (call) => this.guarded(slot, epoch, call), following);
  }

  private assertLive(epoch: Epoch): void {
    if (epoch.dead) {
      throw new Error("capability relocked; re-acquire via onUnlocked");
    }
  }

  /** Build a fresh epoch for an unlocked capability: instantiate the builder,
   *  wire its events (messaging client), fire onUnlocked (when `fire`), THEN
   *  start it. The prior epoch (if any) must already be torn down.
   *
   *  Ordering matters: onUnlocked fires BEFORE startInstance, so what a caller
   *  sets up synchronously in its callback, such as the channel this connection
   *  is, is there for a client that delivers as soon as it runs. The instance
   *  exists by then, so a send inside the callback works. */
  private buildEpoch(slot: CapabilitySlot, fire: boolean): void {
    const cred = this.cred;
    const ticket = this.machine.credential;
    if (!cred || ticket === undefined) {
      this.log.error("buildEpoch missing live credential", {
        connectionId: this.id,
        capability: slot.cap,
      });
      return;
    }
    const kit = this.makeKit(this.grantEpoch);
    const instance = this.build(slot, cred, kit);
    const epoch: Epoch = {
      token: ticket,
      credential: cred,
      kit,
      scope: Scope.makeUnsafe(),
      instance,
      dead: false,
      backoffGen: 0,
      disconnectStreak: 0,
    };
    slot.epoch = epoch;
    // Before the instance starts (see the method doc).
    if (fire) this.registry.fireUnlock(slot.cap, this);
    this.startInstance(slot, epoch);
    if (slot.kind === "actor") this.registry.clientChanged(this.id);
  }

  /** The capability of `slot`, on `credential`. A kind with an adapter acts
   *  through the client its adapter creates. */
  private build({ kind }: CapabilitySlot, credential: Credential, kit: RuntimeKit) {
    const { descriptor } = this;
    if (kind === "messaging") return this.messaging!.createClient(credential, kit);
    return descriptor.adapter
      ? descriptor.adapter.createClient(addressOf(descriptor, this.profile), credential, this.id)
      : descriptor.capabilities!.actor!.build(credential, kit);
  }

  /** Hands `msg` to whoever receives for every connection. Settles once it is
   *  accepted, which ends any backoff run; rejects when it was not. A message
   *  read before a new grant replaced its epoch still counts. One that comes
   *  while the capability is locked is dropped. */
  private async accept(slot: CapabilitySlot, epoch: Epoch, msg: Message): Promise<void> {
    if (!slot.epoch) return;
    try {
      await this.registry.received(this, msg);
    } catch (err) {
      // A refusal is logged where it happens, and is no bug of the receiver.
      if (err instanceof DeliveryRefused) {
        this.log.debug("message refused for now", { connectionId: this.id, error: errMsg(err) });
      } else {
        this.log.error("receiving a message threw", { connectionId: this.id, error: errMsg(err) });
      }
      throw err;
    }
    epoch.disconnectStreak = 0;
  }

  /**
   * Takes what a mailbox request holds for this connection: runs its events in
   * order, then delivers its messages through the live client. A chat's
   * messages go one at a time, each once the one before is recorded, and a
   * chat stops at its first that is not, so a resend records them in order;
   * different chats go side by side. A chat's messages wait for those of an
   * earlier request still being delivered, which the mailbox may have stopped
   * waiting for. `taken` once Chats has recorded every
   * message; `not_yet` when one was refused for now, so the mailbox sends the
   * request again and Chats records each message once.
   */
  async takeFromMailbox(contents: MailboxContents): Promise<"taken" | "not_yet"> {
    const slot = this.slots.get("chat");
    const epoch = slot?.epoch;
    if (!slot || !epoch) throw new IngressUnavailable(this.id);
    for (const event of contents.events ?? []) await settled(event);
    const chats = new Map<string, Message[]>();
    for (const msg of contents.messages) {
      const chat = chats.get(msg.where.chatId);
      if (chat) chat.push(msg);
      else chats.set(msg.where.chatId, [msg]);
    }
    // Every chat settles before the mailbox is answered.
    const delivered = await Promise.allSettled(
      [...chats].map(([chatId, messages]) =>
        this.afterChat(chatId, async () => {
          for (const msg of messages) {
            // A client torn down mid-request has no handlers left to record
            // the rest, so they wait for the resend.
            if (epoch.dead) throw new RecordingStopped();
            await this.accept(slot, epoch, msg);
          }
        }),
      ),
    );
    const failures = delivered.flatMap((s) => (s.status === "rejected" ? [s.reason] : []));
    const failure = failures.find((err) => !(err instanceof DeliveryRefused));
    if (failure !== undefined) throw failure;
    return failures.length > 0 ? "not_yet" : "taken";
  }

  /** Runs `deliver` once every earlier delivery of `chatId` has settled. */
  private afterChat(chatId: string, deliver: () => Promise<void>): Promise<void> {
    const before = this.chatDeliveries.get(chatId) ?? Promise.resolve();
    const run = before.then(deliver, deliver);
    const tail = run.catch(() => {});
    this.chatDeliveries.set(chatId, tail);
    void tail.then(() => {
      if (this.chatDeliveries.get(chatId) === tail) this.chatDeliveries.delete(chatId);
    });
    return run;
  }

  /** Start a long-lived instance (messaging client), wiring deliver into the
   *  current epoch's handler list and fault into the runtime decoration. Actor
   *  has no run(). Delivery routes through the SLOT so a backoff rebuild
   *  (new instance, same epoch/wrapper) keeps existing handlers wired. */
  private startInstance(slot: CapabilitySlot, epoch: Epoch): void {
    if (slot.kind !== "messaging") return;
    epoch.stopReceiving = receiveOn(
      epoch.instance as AnyMessagingClient,
      (msg) => {
        epoch.disconnectStreak = 0; // a successful delivery ends any backoff run
        // Nobody waits on it (MessagingClient.receive): the catch leaves no unhandled
        // rejection.
        this.accept(slot, epoch, msg).catch(() => {});
      },
      (err) => this.handleFault(slot, err, epoch),
    );
  }

  /** Stop and discard a capability's current epoch (relock). Handler lists are
   *  cleared so no listeners survive into a future epoch. */
  private teardownEpoch(slot: CapabilitySlot): void {
    const epoch = slot.epoch;
    if (!epoch) return;
    epoch.dead = true;
    epoch.backoffGen++; // cancel any in-flight backoff loop
    this.stopInstance(slot, epoch);
    slot.epoch = null;
    if (slot.kind === "actor") this.registry.clientChanged(this.id);
  }

  private stopInstance(slot: CapabilitySlot, epoch: Epoch): void {
    // Nobody waits for a relock's drain, except a disconnect that takes back access.
    const draining: Promise<void> = this.stopInstanceAwaiting(slot, epoch).finally(() =>
      this.retiring.delete(draining),
    );
    this.retiring.add(draining);
  }

  /** Stops a capability's instance and waits for what it drains, as a graceful
   *  shutdown does. A stop that fails is logged. */
  private async stopInstanceAwaiting(slot: CapabilitySlot, epoch: Epoch): Promise<void> {
    try {
      await (slot.kind === "actor"
        ? settled(
            Effect.andThen(
              Scope.close(epoch.scope, Exit.void),
              (epoch.instance as Actor).close ?? Effect.void,
            ),
          )
        : epoch.stopReceiving?.());
    } catch (err) {
      this.warnStopThrew(slot, err);
    }
  }

  private warnStopThrew(slot: CapabilitySlot, err: unknown): void {
    this.log.warn("capability stop() threw", {
      connectionId: this.id,
      capability: slot.cap,
      error: errMsg(err),
    });
  }

  /** Tear down every capability (registry.remove). */
  teardownAll(): void {
    for (const slot of this.slots.values()) this.teardownEpoch(slot);
  }

  /** Tear down every capability, AWAITING each instance's stop() drain (graceful
   *  shutdown, registry.stopAll). Mirrors teardownEpoch's bookkeeping but blocks
   *  on the transport drain. */
  async teardownAllAwaiting(): Promise<void> {
    for (const slot of this.slots.values()) {
      const epoch = slot.epoch;
      if (!epoch) continue;
      epoch.dead = true;
      epoch.backoffGen++; // cancel any in-flight backoff loop
      await this.stopInstanceAwaiting(slot, epoch);
      slot.epoch = null;
    }
  }

  /** Re-evaluate every capability. Locked→unlocked builds a fresh epoch
   *  (fires onUnlocked); unlocked→locked tears down; still-unlocked rebuilds
   *  on the new credential (stop then build, fires). */
  private reconcile(): void {
    if (!this.registry.capabilitiesMayActivate()) return;
    for (const slot of this.slots.values()) {
      const shouldBeUnlocked = this.unlocked();
      const isUnlocked = slot.epoch !== null;
      if (shouldBeUnlocked && !isUnlocked) {
        this.buildEpoch(slot, /* fire */ true);
      } else if (!shouldBeUnlocked && isUnlocked) {
        this.teardownEpoch(slot);
      } else if (shouldBeUnlocked && isUnlocked) {
        this.teardownEpoch(slot);
        this.buildEpoch(slot, /* fire */ true);
      }
    }
  }

  /** The kit a capability built on the grant `grantEpoch` gets. Its own
   *  state is written by it alone, outside the mailbox: the grant never
   *  changes with it. */
  private makeKit(grantEpoch: string | null): RuntimeKit {
    return {
      connectionId: this.id,
      accountId: this.account?.id ?? null,
      profile: this.profile,
      registerIngress: (handler) => this.registry.registerIngress(this.id, handler),
      registerMailboxReader: (read) => this.registry.registerMailboxReader(this.id, read),
      privateState: {
        load: promised(() => this.store.privateStateOf(this.id, grantEpoch)),
        save: (state) => promised(() => this.store.savePrivateState(this.id, grantEpoch, state)),
      },
    };
  }

  grants(): Record<GrantName, GrantState> {
    const out: Record<GrantName, GrantState> = {};
    out[this.descriptor.grant] = this.grantState();
    return out;
  }

  /** Faults a running client reports or ends with. */
  private handleFault(slot: CapabilitySlot, err: ReceiveFault, source: Epoch): void {
    if (err instanceof Disconnected) {
      // A fault callback can outlive its epoch: transports fire terminal
      // errors from in-flight work while teardown is still draining. Only the
      // current, live epoch is rebuilt.
      if (source.dead || slot.epoch !== source) return;
      void this.handleDisconnected(slot, err).catch((error: unknown) => {
        this.log.error("Disconnected rebuild failed", {
          connectionId: this.id,
          capability: slot.cap,
          error: errMsg(error),
        });
      });
      return;
    }
    this.reportRejected(source.token);
  }

  /** Faults thrown from act.invoke or a messaging call. The caller still gets
   *  the original error; the grant hears the rejection in a turn. Any other
   *  thrown error is a plain application error. */
  private handleThrownFault(_slot: CapabilitySlot, err: unknown, source: Epoch): void {
    if (err instanceof CredentialRejected) this.reportRejected(source.token);
  }

  /** Disconnected: never touches grant state. Backoff, then rebuild the SAME
   *  epoch's instance on the credential it was built on, swapping the
   *  current-instance slot so the public wrapper survives. No onUnlocked
   *  re-fire. Backoff resets on the next successful build+start after a full
   *  wait. Once Rome stops, nothing is rebuilt. */
  private async handleDisconnected(slot: CapabilitySlot, _err: Disconnected): Promise<void> {
    const epoch = slot.epoch;
    if (!epoch || epoch.dead) return;
    const gen = ++epoch.backoffGen;
    const { baseMs, maxMs } = this.registry.getBackoff();
    // Wait exponent = the number of consecutive Disconnected faults so far.
    // First fault waits base·2^0, second consecutive waits base·2^1, etc. The
    // streak is reset to 0 by a successful delivery (startInstance), NOT by a
    // rebuild — a rebuild that immediately re-faults keeps escalating the wait.
    const attempt = epoch.disconnectStreak;
    epoch.disconnectStreak = attempt + 1;
    const waitMs = Math.min(baseMs * 2 ** attempt, maxMs);
    // Stop the current (faulted) instance before waiting.
    this.stopInstance(slot, epoch);
    await this.registry.doSleep(waitMs);
    if (epoch.dead || epoch.backoffGen !== gen) return; // superseded/relocked
    if (this.registry.isStopping()) return;
    try {
      const instance = this.build(slot, epoch.credential, epoch.kit);
      epoch.instance = instance;
      this.startInstance(slot, epoch);
    } catch (err) {
      this.log.warn("Disconnected rebuild threw; will retry on next fault", {
        connectionId: this.id,
        capability: slot.cap,
        error: errMsg(err),
      });
    }
  }
}

/** AuthState is a thin façade over the owning ConnectionImpl. */
class AuthStateImpl implements AuthState {
  constructor(private readonly conn: ConnectionImpl) {}
  grants(): Record<GrantName, GrantState> {
    return this.conn.grants();
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Whether `work` settles within `ms`. It goes on alone when it does not. */
async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Promises to those waiting for one outcome. */
class Waiters<T> {
  readonly promise: Promise<T>;
  settle!: (value: T) => void;
  fail!: (err: unknown) => void;
  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      this.settle = resolve;
      this.fail = reject;
    });
    // Nobody may be waiting when it fails.
    this.promise.catch(() => {});
  }
}
