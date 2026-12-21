// Connection lifecycle registry. Vocabulary: docs/design/connections.md.

import { KIND_EXCLUDES } from "@rome/api-types/connection-kind-entries";
import { Effect } from "effect";
import type { DrizzleTx } from "../db/index.js";
import { createLogger, type Logger } from "../logger.js";
import { GroupActors } from "./actor/group-actor.js";
import { disconnectOperation } from "./actor/disconnect-operation.js";
import { saveUntilLanded } from "./actor/rotated-save.js";
import { type RenewalOutcome, renewal } from "./actor/renewal.js";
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
  accountOf,
  brokenGrant,
  disconnectingGrant,
  givenGrant,
  reachedAccount,
  reachesAnotherAccount,
  renewedGrant,
  sameAccount,
  toPersisted,
} from "./connection.js";
import type { ConnectionEventHandler } from "./events.js";
import type { ConnectionRecord, ConnectionsRepository } from "./repository.js";
import type { Message } from "./message.js";
import {
  AccountAlreadyConnectedError,
  CredentialRejected,
  Disconnected,
  DuplicateKindConnectionsError,
  GrantNotWanted,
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
  MailboxContents,
  MailboxDelivery,
  MailboxRead,
  OperationCall,
  OperationResult,
  ProfileRecord,
  RuntimeKit,
  SecretRecord,
  StreamFault,
  Talker,
  Watch,
  WatchEvent,
  Watcher,
} from "./types.js";

type CapabilityKind = "talker" | "actor" | "watcher";

const KIND_OF: Record<Capability, CapabilityKind> = {
  chat: "talker",
  act: "actor",
  watch: "watcher",
};

/** How {@link ConnectionRegistry.giveGrant} writes. */
export interface GiveGrantOptions {
  /** A participant run in the grant's transaction (an own-account connect's write). */
  inTx?: (tx: DrizzleTx) => void;
  /** Mint another account of the connection kind rather than fill its first one. Only
   *  read when no connection id is addressed. */
  another?: boolean;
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

/** Rehydrate a live Credential from a persisted envelope. Inline custody hands
 *  back the stored record; external custody re-wraps `resolveExternal` — never
 *  grants. A `{ kind: "external" }` row without a resolver is a descriptor bug. */
function fromPersisted(persisted: PersistedCredential, scheme: AuthScheme): Credential {
  if (persisted.material.kind === "external") {
    const resolve = scheme.resolveExternal;
    if (!resolve) {
      throw new Error("external-custody credential has no resolveExternal on its scheme");
    }
    return { material: resolve, expiresAt: persisted.expiresAt };
  }
  return { material: persisted.material.record, expiresAt: persisted.expiresAt };
}

/** A capability's live epoch: the built instance plus the runtime-facing
 *  wrapper. The wrapper delegates to a MUTABLE current-instance slot so a
 *  Disconnected backoff rebuild can swap the instance while callers keep the
 *  same handle; a relock (grant change) discards the whole epoch. */
interface Epoch {
  /** The ticket of the credential it was built on: its rejections and
   *  rotations carry it. */
  readonly token: number;
  /** The current built instance (swapped by backoff rebuild). */
  instance: Talker | Actor | Watcher;
  /** True once the epoch has been torn down; wrapper calls then throw. */
  dead: boolean;
  /** In-flight Disconnected backoff generation; cancels superseded loops. */
  backoffGen: number;
  /** Consecutive Disconnected failures in the current backoff run; the
   *  exponent for the wait, reset to 0 after a stable rebuild. */
  disconnectStreak: number;
}

/** Per-capability slot on a ConnectionImpl. Holds the current epoch (or null
 *  when locked) and the caller-facing wrapper bound to the mutable slot. */
interface CapabilitySlot {
  readonly cap: Capability;
  readonly kind: CapabilityKind;
  readonly needs: readonly GrantName[];
  readonly subscriptionGated: boolean;
  readonly degradation?: (instance: Talker) => import("./types.js").CapabilityDegradation | null;
  epoch: Epoch | null;
  /** Talk/Act/Watch handler registrations for the CURRENT epoch — dropped on
   *  relock so no duplicate listeners survive across epochs. */
  messageHandlers: Array<(msg: Message) => Promise<void>>;
  eventHandlers: Array<(event: WatchEvent) => void>;
}

/** A registered descriptor plus its precomputed capability metadata. */
interface RegisteredDescriptor {
  readonly descriptor: ConnectionDescriptor;
}

/** How long a disconnect's operation waits for the transports' drain, and
 *  for each try of the take-back at the platform. It runs beside the group's
 *  mailbox, so nothing else waits for it but the guardian who disconnects,
 *  whose request the iOS and Android apps give up on after 30 s: the drain,
 *  three tries and the 1 and 2 s between them end within 26 s. */
const DRAIN_TIMEOUT_MS = 5 * 1000;
const TAKE_BACK_TIMEOUT_MS = 6 * 1000;
/** How long Rome, as it stops, waits for each capability to stop, which
 *  includes saving the material it last rotated. */
const STOP_TIMEOUT_MS = 5 * 1000;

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
    watch: [],
  };
  /** One mailbox per connection group: a kind and the kinds it excludes.
   *  Every change to a connection is a turn of its group's mailbox
   *  (docs/design/connections-state-machine.md). */
  private readonly groups = new GroupActors();
  /** The one counter every ticket comes from. */
  private tickets = 0;
  /** Set by stopAll: commands are refused from then on. */
  private stopping = false;
  private readonly ingressHandlers = new Map<ConnectionId, (input: unknown) => Promise<unknown>>();
  private readonly mailboxReaders = new Map<
    ConnectionId,
    (request: MailboxDelivery) => Promise<MailboxRead>
  >();
  private capabilityActivationPaused = false;

  constructor(deps: ConnectionRegistryDeps) {
    this.log = deps.logger ?? createLogger("connections");
    this.store = new ConnectionStore(
      deps.repository,
      (kind) => this.descriptors.get(kind)?.descriptor.custody,
      this.log,
    );
    this.clock = deps.clock ?? (() => new Date());
    this.backoff = deps.backoff ?? DEFAULT_BACKOFF;
    this.sleep = deps.sleep ?? defaultSleep;
    this.raise = deps.onEvent ?? (() => {});
  }

  /** Declare a connection kind. Boot-time only. Validates that the connection
   *  kind is unique. */
  register(desc: ConnectionDescriptor): void {
    if (this.descriptors.has(desc.connectionKind)) {
      throw new Error(
        `duplicate connection descriptor for connection kind "${desc.connectionKind}"`,
      );
    }
    this.descriptors.set(desc.connectionKind, { descriptor: desc });
  }

  /** True iff a descriptor has been registered for `connectionKind`. Lets callers
   *  skip connection kinds this registry does not know about — e.g. a test that
   *  registers only a subset. */
  isRegistered(connectionKind: string): boolean {
    return this.descriptors.has(connectionKind);
  }

  /** Read the registered integration declaration. Generic identity surfaces use
   *  its reviveProfile hook instead of inspecting integration-owned profile keys. */
  getDescriptor(connectionKind: string): ConnectionDescriptor | null {
    return this.descriptors.get(connectionKind)?.descriptor ?? null;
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
   *  process's own copies of credentials (a kind's custody, on a tmpfs a
   *  restart wipes) are written again from the store beside it: load never
   *  waits on a kind's tool, such as `gh` checking a token over the network. */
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
      const conn = new ConnectionImpl(rec, registered.descriptor, this);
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
   *  that already holds a Connection; a grant asked for another account
   *  (`grant` with `another`) adds a second. */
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
    const conn = new ConnectionImpl(record, registered.descriptor, this);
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

  /** Stop every live capability instance across every connection WITHOUT
   *  deleting connections or touching grant state — the graceful-shutdown
   *  counterpart to the adapter `stop()` loop. Commands are refused from the
   *  start and no capability starts again; events still run, so a capability
   *  whose `stop()` saves its last rotated material gets it saved. Each
   *  Talker/Watcher `stop()` is AWAITED, so a transport that drains
   *  asynchronously (grammy's `bot.stop()`) completes before the process moves
   *  on. Then the mailboxes stop, and work running beside them is dropped: a
   *  renewal's answer that comes later is as if none came. The store is
   *  untouched, so the next boot's `load()` rehydrates. */
  async stopAll(): Promise<void> {
    this.stopping = true;
    this.capabilityActivationPaused = true;
    for (const conn of this.connections.values()) conn.hurrySaves();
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

  /** Remove `id` when no grant connects it, as {@link remove} does, in one
   *  turn with the check. Answers "kept" for a connection a grant still
   *  connects, and "gone" once it is removed, now or by a disconnect that ran
   *  first. */
  async removeUnconnected(id: ConnectionId): Promise<"kept" | "gone"> {
    const conn = this.connections.get(id);
    if (!conn) return "gone";
    const outcome = await this.command(conn.connectionKind, async () => {
      const current = this.connections.get(id);
      if (!current) return "gone";
      if (!(await isUnconnectedAccount(this, current))) return "kept";
      this.removeInTurn(current);
      return "removed";
    });
    if (outcome === "kept") return outcome;
    // Only a removal here changes the copies outside Rome.
    if (outcome === "removed") await this.store.settledFor(conn.connectionKind);
    return "gone";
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
  }

  /** End a connection, whatever its kind: it stops its capabilities and runs
   *  the kind's disconnect operation, then is deleted. Answers
   *  why the platform may still hold the access, when taking it back failed;
   *  the connection ends either way. A second disconnect while one runs waits
   *  for the same end. */
  async disconnect(id: ConnectionId): Promise<DisconnectOutcome> {
    const conn = this.connections.get(id);
    if (!conn) throw new Error(`unknown connection "${id}"`);
    const { connectionKind } = conn;
    // The end is waited for outside the turn, so a second disconnect joins
    // this one.
    const { ended } = await this.command(connectionKind, async () => {
      // A disconnect that ran while this one waited may have removed it.
      const current = this.connections.get(id);
      if (!current) return { ended: Promise.resolve({}) };
      return current.requestDisconnect();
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
   *  else mint one), or omit it with `opts.another` to mint another account of
   *  the connection kind whether or not it holds one. Refused while the
   *  connection, or a kind it excludes, is still disconnecting, and when it
   *  reaches another account than the connection it fills. A connection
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

  /** Run `work` as a turn of the mailbox of `connectionKind`'s group, once
   *  every turn posted before it has finished. */
  inGroup<T>(connectionKind: string, work: () => Promise<T>): Promise<T> {
    return this.groups.of(groupOf(connectionKind)).turn(work);
  }

  /** Run `work` beside the mailbox of `connectionKind`'s group. */
  besideGroup(connectionKind: string, work: Effect.Effect<void>): Promise<void> {
    return this.groups.of(groupOf(connectionKind)).spawn(work);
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
    if (this.connections.get(conn.id) === conn) this.connections.delete(conn.id);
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
    // A kind it excludes holds its grant until its disconnect is deleted.
    const excluding = [...this.connections.values()].find(
      (other) =>
        (KIND_EXCLUDES[connectionKind] ?? []).includes(other.connectionKind) &&
        other.phase !== "unauthorized",
    );
    if (excluding) {
      if (opts.signIn) return excluding;
      throw new Error(
        `${label(excluding.connectionKind)} is connected, and only one of it and ${label(connectionKind)} can be. Disconnect it in Settings → Connections first.`,
      );
    }
    let conn: ConnectionImpl | undefined = connectionId
      ? this.connections.get(connectionId)
      : opts.another
        ? undefined
        : await this.placeholderTarget(connectionKind);
    if (connectionId && !conn) {
      throw new Error(`Connection "${connectionId}" no longer exists; setup cannot grant.`);
    }
    const account =
      registered && profile !== undefined ? accountOf(registered.descriptor, profile) : undefined;
    // A connection's account never changes, so a grant that reaches another
    // account than the one `conn` reaches is refused: the guardian disconnects
    // it first (docs/design/connections.md).
    if (registered && account && conn) {
      const held = (await this.store.grantOf(conn.id)) ?? NO_GRANT;
      if (reachesAnotherAccount(registered.descriptor, held, account)) {
        if (opts.signIn) return conn;
        // A grant that addresses no connection, on a kind that holds several
        // accounts, is adding an account: it mints beside the one it found.
        if (connectionId || !registered.descriptor.severalAccounts) {
          throw new Error(
            `${label(connectionKind)} is connected to another account. Disconnect it in Settings → Connections first, then connect this account.`,
          );
        }
        conn = undefined;
      }
    }
    const beingDisconnected = new Error(
      `${label(connectionKind)} is being disconnected. Connect it again once that finishes.`,
    );
    const minting = !conn;
    if (minting && !registered) {
      throw new Error(`no registered descriptor for connection kind "${connectionKind}"`);
    }
    if (minting && registered?.descriptor.deprecated) {
      throw new Error(
        `${registered.descriptor.label ?? connectionKind} is deprecated, so Rome connects no new one.`,
      );
    }

    const id = conn?.id ?? crypto.randomUUID();
    if (registered && account) {
      await this.refuseAccountHeldElsewhere(registered.descriptor, id, account);
    }
    const createdAt = this.clock();
    const grantValue = givenGrant(this.now(), credential, crypto.randomUUID(), profile, account);
    const record: ConnectionRecord = conn?.record ?? {
      id,
      connectionKind,
      label: connectionKind,
      createdAt,
    };

    // One transaction spanning every durable write of the grant: mint (if a
    // placeholder), the credential/profile, and the caller's participant.
    const write = (tx: DrizzleTx) => {
      this.store.save(tx, { ...record, grant: grantValue });
      this.raise(
        tx,
        minting
          ? { kind: "connected", connection: record, profile, account, granted: true }
          : { kind: "fixed", connection: { id, connectionKind }, profile, account },
      );
      opts.inTx?.(tx);
    };
    const target = conn ?? new ConnectionImpl(record, registered!.descriptor, this);
    // A minted connection is listed before its capabilities start, so an
    // onUnlocked handler finds it.
    if (minting) this.connections.set(id, target);
    let reply: Reply;
    try {
      reply = await target.grant(credential, () => this.store.transaction(write));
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
    const other =
      (await this.store.reaching(account, connectionId)) ??
      (await this.unrecordedReaching(account, connectionId));
    if (other) {
      throw new AccountAlreadyConnectedError(descriptor.connectionKind, account.accountId, other);
    }
  }

  /** The Connection, other than `exceptId`, whose held grant has no stored
   *  account but whose profile names `account`. The boot pass leaves such a
   *  grant when an older connection reached the same account, and it still
   *  reaches that account once the older one is disconnected. */
  private async unrecordedReaching(
    account: GrantAccount,
    exceptId: ConnectionId,
  ): Promise<ConnectionId | null> {
    for (const record of await this.store.heldWithoutAccount(exceptId)) {
      const kind = this.connections.get(record.custody)?.connectionKind;
      const descriptor = kind ? this.descriptors.get(kind)?.descriptor : undefined;
      const held = descriptor ? reachedAccount(descriptor, record) : undefined;
      if (held && sameAccount(held, account)) {
        return record.custody;
      }
    }
    return null;
  }

  /** In-memory subscription gate for subscription-gated Watchers (phase 6
   *  persists real subscription state). Transitions build/teardown the watch
   *  epoch and fire onUnlocked exactly like a grant change. */
  async setWatchSubscribed(connectionId: ConnectionId, subscribed: boolean): Promise<void> {
    const conn = this.connections.get(connectionId);
    if (!conn) throw new Error(`unknown connection "${connectionId}"`);
    await this.inGroup(conn.connectionKind, async () => conn.setWatchSubscribed(subscribed));
  }

  /** Renew every authorized credential that expires within `withinMs`, before it
   *  lapses. A credential nothing reports as rejected (an OAuth token a separate
   *  process reads from its custody file) never reaches the fault-driven renew, so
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
   *  grant, fix after degrade, subscription arrival).
   *
   *  Delivery guarantee: only handlers a caller registers SYNCHRONOUSLY inside
   *  the onUnlocked callback (via `conn.hearTalker` / `conn.watch.onEvent`)
   *  are guaranteed to see the epoch's FIRST deliveries. For a fresh unlock epoch
   *  the registry fires onUnlocked before the capability's stream starts, so a
   *  synchronous registration is wired before start() runs; a handler attached
   *  later (after an await, or on an already-unlocked connection whose stream is
   *  already running) may miss deliveries the stream emitted synchronously from
   *  start(). Send-before-start is permitted: the instance exists when the
   *  callback runs, so a send through `conn.withTalker` inside it works. */
  onUnlocked(cap: Capability, handler: (conn: Connection) => void): void {
    this.unlockHandlers[cap].push(handler);
    for (const conn of this.connections.values()) {
      if (conn.isUnlocked(cap)) this.fireOne(cap, handler, conn);
    }
  }

  registerIngress(
    connectionId: ConnectionId,
    handler: (input: unknown) => Promise<unknown>,
  ): () => void {
    this.ingressHandlers.set(connectionId, handler);
    return () => {
      if (this.ingressHandlers.get(connectionId) === handler)
        this.ingressHandlers.delete(connectionId);
    };
  }

  registerMailboxReader(
    connectionId: ConnectionId,
    read: (request: MailboxDelivery) => Promise<MailboxRead>,
  ): () => void {
    this.mailboxReaders.set(connectionId, read);
    return () => {
      if (this.mailboxReaders.get(connectionId) === read) this.mailboxReaders.delete(connectionId);
    };
  }

  /**
   * Hands a mailbox request to connection `connectionId`'s reader, and takes
   * what it holds (ConnectionImpl.takeFromMailbox). Null when the connection
   * reads no mailbox requests, so its ingress takes them instead. Throws
   * {@link IngressUnavailable} while the connection has no live talker.
   */
  async receive(
    connectionId: ConnectionId,
    request: MailboxDelivery,
  ): Promise<"taken" | "rejected" | "not_yet" | "not_mine" | null> {
    const read = this.mailboxReaders.get(connectionId);
    if (!read) return null;
    const conn = this.connections.get(connectionId);
    if (!conn) throw new IngressUnavailable(connectionId);
    const contents = await read(request);
    if (typeof contents === "string") return contents;
    return conn.takeFromMailbox(contents);
  }

  async ingest(connectionId: ConnectionId, input: unknown): Promise<unknown> {
    const handler = this.ingressHandlers.get(connectionId);
    if (!handler) throw new IngressUnavailable(connectionId);
    return handler(input);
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
  /** Those waiting for the disconnect running to be deleted. */
  private ending: Waiters<DisconnectOutcome> | undefined;
  /** How many times the disconnect running has started. */
  private disconnectTries = 0;
  // The last mailbox delivery of each chat, so the next waits for it.
  private readonly chatDeliveries = new Map<string, Promise<void>>();
  /** The stop() drains of transports torn down without waiting. */
  private readonly retiring = new Set<Promise<void>>();

  private readonly slots = new Map<Capability, CapabilitySlot>();
  private watchSubscribed = false;

  readonly id: ConnectionId;
  readonly connectionKind: string;
  readonly label: string;
  readonly createdAt: Date;

  constructor(
    /** What this connection is apart from its grant, as it is kept. */
    readonly record: ConnectionRecord,
    readonly descriptor: ConnectionDescriptor,
    private readonly registry: ConnectionRegistry,
  ) {
    this.id = record.id;
    this.connectionKind = record.connectionKind;
    this.label = record.label;
    this.createdAt = record.createdAt;
    for (const cap of ["chat", "act", "watch"] as const) {
      const kind = KIND_OF[cap];
      const capDef = descriptor.capabilities[kind];
      if (!capDef) continue;
      const gated =
        kind === "watcher" && descriptor.capabilities.watcher?.subscriptionGated === true;
      this.slots.set(cap, {
        cap,
        kind,
        needs: [descriptor.grant],
        subscriptionGated: gated,
        degradation: kind === "talker" ? descriptor.capabilities.talker?.degradation : undefined,
        epoch: null,
        messageHandlers: [],
        eventHandlers: [],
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
    if (rec.state === "authorized" && rec.credential) {
      // An expired credential loads as it is: load reads only the store, and
      // the renewal pass that starts at boot renews it.
      this.cred = fromPersisted(rec.credential, this.descriptor.auth);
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
      if (this.unlocked(slot) && !slot.epoch) this.buildEpoch(slot, /* fire */ true);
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

  /** In a turn: grant `credential`, saved by `save`. */
  async grant(credential: Credential, save: () => void): Promise<Reply> {
    const { reply } = await this.handle(
      { type: "grant" },
      {
        "save-credential": () => {
          save();
          this.cred = credential;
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
    const scheme = this.descriptor.auth;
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
            () => scheme.renew(cred),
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
          this.cred = outcome.credential;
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

  /** In a turn: a capability built on the credential `ticket` rotated its
   *  material. Saved in place: no capability is rebuilt. */
  private async rotate(ticket: number, material: SecretRecord): Promise<void> {
    await this.handle(
      { type: "rotated", ticket },
      {
        "save-material": async () => {
          const next: Credential = { material, expiresAt: this.cred?.expiresAt ?? "never" };
          await this.replaceGrant((current) => ({ ...current, credential: toPersisted(next) }));
          this.cred = next;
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
   *  most {@link DRAIN_TIMEOUT_MS}), it takes back at the platform what
   *  the grant gave, in a limited number of tries. What that covers past
   *  Rome, such as a token a renewal still running mints, is the kind's
   *  business: a gateway lets go of every token it gave this instance.
   *  Answers why the last try failed, or null. */
  private disconnectOperation(): Effect.Effect<string | null> {
    if (this.descriptor.onDisconnect === undefined) return Effect.succeed(null);
    const drained = Effect.promise(async () => {
      if (!(await within(Promise.all([...this.retiring]), DRAIN_TIMEOUT_MS))) {
        this.log.warn("a transport did not stop in time; taking back access anyway", {
          connectionId: this.id,
        });
      }
    });
    return Effect.andThen(
      drained,
      disconnectOperation(() => this.takeBack(), this.registry.getBackoff().baseMs),
    );
  }

  /** The grant's state as the API reads it. */
  private grantState(): GrantState {
    if (this.machine.phase === "working" || this.machine.phase === "renewing") return "authorized";
    return this.machine.phase === "broken" ? "degraded" : "unauthorized";
  }

  /** unlocked(cap) ⇔ implemented AND needs ⊆ liveGrants AND (not a gated
   *  watcher OR subscribed). */
  private unlocked(slot: CapabilitySlot): boolean {
    if (this.grantState() !== "authorized") return false;
    if (slot.cap === "watch" && slot.subscriptionGated && !this.watchSubscribed) return false;
    return true;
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
      watch: this.capStatus("watch"),
    };
  }

  private capStatus(cap: Capability): CapabilityStatus {
    const slot = this.slots.get(cap);
    if (!slot) return { state: "unsupported" };
    const missing = this.grantState() === "authorized" ? [] : [...slot.needs];
    if (missing.length > 0) return { state: "needs-auth", missingGrants: missing };
    if (cap === "watch" && slot.subscriptionGated && !this.watchSubscribed) {
      return { state: "needs-subscription" };
    }
    if (cap === "chat" && slot.epoch) {
      const degradation = slot.degradation?.(slot.epoch.instance as Talker);
      if (degradation) return { state: "unlocked", degradation };
    }
    return { state: "unlocked" };
  }

  withTalker<T>(call: (talker: Omit<Talker, "start" | "stop">) => T): T | undefined {
    const slot = this.slots.get("chat");
    const epoch = slot?.epoch;
    if (!slot || !epoch) return undefined;
    let answer: T;
    try {
      answer = call(epoch.instance as Talker);
    } catch (err) {
      this.handleThrownFault(slot, err, epoch);
      throw err;
    }
    if (answer instanceof Promise) {
      answer.catch((err: unknown) => this.handleThrownFault(slot, err, epoch));
    }
    return answer;
  }

  hearTalker(handler: (message: Message) => Promise<void>): (() => void) | null {
    const slot = this.slots.get("chat");
    if (!slot || !slot.epoch) return null;
    slot.messageHandlers.push(handler);
    return () => {
      const index = slot.messageHandlers.indexOf(handler);
      if (index >= 0) slot.messageHandlers.splice(index, 1);
    };
  }

  get act(): Act | null {
    const slot = this.slots.get("act");
    if (!slot || !slot.epoch) return null;
    return this.actWrapper(slot, slot.epoch);
  }
  get watch(): Watch | null {
    const slot = this.slots.get("watch");
    if (!slot || !slot.epoch) return null;
    return this.watchWrapper(slot, slot.epoch);
  }

  private actWrapper(slot: CapabilitySlot, epoch: Epoch): Act {
    return {
      operations: () => {
        this.assertLive(epoch);
        return (epoch.instance as Actor).operations();
      },
      invoke: async (call: OperationCall): Promise<OperationResult> => {
        this.assertLive(epoch);
        try {
          return await (epoch.instance as Actor).invoke(call);
        } catch (err) {
          this.handleThrownFault(slot, err, epoch);
          throw err;
        }
      },
    };
  }

  private watchWrapper(slot: CapabilitySlot, epoch: Epoch): Watch {
    return {
      onEvent: (handler) => {
        this.assertLive(epoch);
        slot.eventHandlers.push(handler);
      },
    };
  }

  private assertLive(epoch: Epoch): void {
    if (epoch.dead) {
      throw new Error("capability relocked; re-acquire via onUnlocked");
    }
  }

  /** Build a fresh epoch for an unlocked capability: instantiate the builder,
   *  wire deliver/fault (Talker/Watcher), fire onUnlocked (when `fire`), THEN
   *  start it. The prior epoch (if any) must already be torn down.
   *
   *  Ordering matters: onUnlocked fires BEFORE startInstance so that handlers a
   *  caller registers SYNCHRONOUSLY inside its onUnlocked callback are wired
   *  into the slot before the stream starts. A Talker/Watcher whose start()
   *  delivers synchronously (e.g. flushing buffered inbound) would otherwise send
   *  into empty handler arrays and drop its first delivery. The instance already
   *  exists when onUnlocked fires, so an onUnlocked handler may send through
   *  `withTalker` before start() has run — send-before-start is permitted. */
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
    const kit = this.makeKit(ticket);
    const capDef = this.descriptor.capabilities[slot.kind];
    if (!capDef) return;
    const instance = capDef.build(cred, kit);
    const epoch: Epoch = {
      token: ticket,
      instance,
      dead: false,
      backoffGen: 0,
      disconnectStreak: 0,
    };
    slot.epoch = epoch;
    slot.messageHandlers = [];
    slot.eventHandlers = [];
    // Fire onUnlocked BEFORE starting the instance so handlers registered
    // synchronously in the callback are wired when the stream starts (see the
    // method doc). A handler may also send through withTalker here — the
    // instance exists, so send-before-start works.
    if (fire) this.registry.fireUnlock(slot.cap, this);
    this.startInstance(slot, epoch);
  }

  /** Hands `msg` to every handler of the chat slot. Settles once every
   *  handler has accepted it, which ends any backoff run; rejects when one did
   *  not (Talker.start). */
  private accept(slot: CapabilitySlot, epoch: Epoch, msg: Message): Promise<void> {
    return Promise.all(
      slot.messageHandlers.map((handler) =>
        handler(msg).catch((err: unknown) => {
          // A refusal is logged where it happens, and is no handler bug.
          if (err instanceof DeliveryRefused) {
            this.log.debug("Talk delivery refused for now", {
              connectionId: this.id,
              error: errMsg(err),
            });
          } else {
            this.log.error("Talk onMessage handler threw", {
              connectionId: this.id,
              error: errMsg(err),
            });
          }
          throw err;
        }),
      ),
    ).then(() => {
      epoch.disconnectStreak = 0;
    });
  }

  /**
   * Takes what a mailbox request holds for this connection: runs its events in
   * order, then delivers its messages through the live talker. A chat's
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
    for (const run of contents.events ?? []) await run();
    const chats = new Map<string, Message[]>();
    for (const msg of contents.messages) {
      const chat = chats.get(msg.where.chatId);
      if (chat) chat.push(msg);
      else chats.set(msg.where.chatId, [msg]);
    }
    // Every chat settles before the mailbox is answered.
    const settled = await Promise.allSettled(
      [...chats].map(([chatId, messages]) =>
        this.afterChat(chatId, async () => {
          for (const msg of messages) {
            // A talker torn down mid-request has no handlers left to record
            // the rest, so they wait for the resend.
            if (epoch.dead) throw new RecordingStopped();
            await this.accept(slot, epoch, msg);
          }
        }),
      ),
    );
    const failures = settled.flatMap((s) => (s.status === "rejected" ? [s.reason] : []));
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

  /** Start a long-lived instance (Talker/Watcher), wiring deliver/emit into the
   *  current epoch's handler list and fault into the runtime decoration. Actor
   *  has no start(). Delivery/emit route through the SLOT so a backoff rebuild
   *  (new instance, same epoch/wrapper) keeps existing handlers wired. */
  private startInstance(slot: CapabilitySlot, epoch: Epoch): void {
    const fault = (err: StreamFault) => this.handleFault(slot, err, epoch);
    if (slot.kind === "talker") {
      const talker = epoch.instance as Talker;
      talker.start((msg) => {
        epoch.disconnectStreak = 0; // a successful delivery ends any backoff run
        // Nobody waits on it (Talker.start): the catch leaves no unhandled
        // rejection.
        this.accept(slot, epoch, msg).catch(() => {});
      }, fault);
    } else if (slot.kind === "watcher") {
      (epoch.instance as Watcher).start((event) => {
        epoch.disconnectStreak = 0; // a successful delivery ends any backoff run
        for (const handler of slot.eventHandlers) {
          try {
            handler(event);
          } catch (err) {
            this.log.error("Watch onEvent handler threw", {
              connectionId: this.id,
              error: errMsg(err),
            });
          }
        }
      }, fault);
    }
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
    slot.messageHandlers = [];
    slot.eventHandlers = [];
  }

  private stopInstance(slot: CapabilitySlot, epoch: Epoch): void {
    try {
      // stop() may return a promise (grammy's bot.stop()). Relock teardown is
      // fire-and-forget: swallow any async rejection so a slow/failing drain
      // during a relock never surfaces as an unhandled rejection. Graceful
      // shutdown uses stopInstanceAwaiting() instead, which awaits the drain.
      const ret =
        slot.kind === "actor"
          ? (epoch.instance as Actor).stop?.()
          : (epoch.instance as Talker | Watcher).stop();
      if (ret instanceof Promise) {
        // A disconnect that takes back access waits for this drain too.
        const draining: Promise<void> = ret
          .catch((err) => this.warnStopThrew(slot, err))
          .finally(() => this.retiring.delete(draining));
        this.retiring.add(draining);
      }
    } catch (err) {
      this.warnStopThrew(slot, err);
    }
  }

  /** Await a capability instance's stop() (graceful shutdown). Unlike
   *  stopInstance, this lets an async transport drain finish before returning. */
  private async stopInstanceAwaiting(slot: CapabilitySlot, epoch: Epoch): Promise<void> {
    try {
      if (slot.kind === "actor") {
        await (epoch.instance as Actor).stop?.();
      } else {
        await (epoch.instance as Talker | Watcher).stop();
      }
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
  /** Rome starts to stop: a rotated save waiting out its backoff tries now,
   *  and keeps trying while the capabilities stop, so a passing failure does
   *  not become lost material. */
  hurrySaves(): void {
    this.stopping = true;
    for (const save of this.rotatedSaves.values()) save.wake();
  }

  async teardownAllAwaiting(): Promise<void> {
    for (const slot of this.slots.values()) {
      const epoch = slot.epoch;
      if (!epoch) continue;
      epoch.dead = true;
      epoch.backoffGen++; // cancel any in-flight backoff loop
      if (!(await within(this.stopInstanceAwaiting(slot, epoch), STOP_TIMEOUT_MS))) {
        this.log.warn("a capability did not stop in time; Rome stops without it", {
          connectionId: this.id,
          capability: slot.kind,
        });
      }
      slot.epoch = null;
      slot.messageHandlers = [];
      slot.eventHandlers = [];
    }
  }

  /** Re-evaluate every capability. Locked→unlocked builds a fresh epoch
   *  (fires onUnlocked); unlocked→locked tears down; still-unlocked rebuilds
   *  on the new credential (stop then build, fires). A rotation does not
   *  come here: it never rebuilds. */
  private reconcile(): void {
    if (!this.registry.capabilitiesMayActivate()) return;
    for (const slot of this.slots.values()) {
      const shouldBeUnlocked = this.unlocked(slot);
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

  /** Rome is stopping: a rotated save waits its shortest time between tries. */
  private stopping = false;
  /** The save of rotated material still to land, one per credential's
   *  ticket, holding the latest material that credential's capability made. */
  private readonly rotatedSaves = new Map<
    number,
    { material: SecretRecord; landed: Promise<void>; wake: () => void }
  >();

  /** The kit a capability built on the credential `ticket` gets. persist
   *  saves rotated material as a turn of the group's mailbox, and tries a
   *  failed save again until it lands. While Rome stops it waits at most
   *  {@link STOP_TIMEOUT_MS} for that: the next boot starts from the old
   *  material, which the platform may refuse. */
  private makeKit(ticket: number): RuntimeKit {
    return {
      connectionId: this.id,
      registerIngress: (handler) => this.registry.registerIngress(this.id, handler),
      registerMailboxReader: (read) => this.registry.registerMailboxReader(this.id, read),
      persist: (material: SecretRecord) => {
        // A save still to land takes the newer material in place of its own.
        const pending = this.rotatedSaves.get(ticket);
        if (pending) {
          pending.material = material;
          // Tried at once, not after the wait a failed save left.
          pending.wake();
          return pending.landed;
        }
        let wake!: () => void;
        const sleeping = () =>
          new Promise<void>((resolve) => {
            wake = resolve;
          });
        let woken = sleeping();
        const save = { material, landed: Promise.resolve(), wake: () => wake() };
        this.rotatedSaves.set(ticket, save);
        save.landed = this.registry
          .besideGroup(
            this.connectionKind,
            saveUntilLanded(
              () =>
                this.registry.inGroup(this.connectionKind, async () => {
                  // Saves again while newer material came during the write.
                  for (;;) {
                    const latest = save.material;
                    await this.rotate(ticket, latest);
                    if (save.material === latest) break;
                  }
                  // In the same step as the check, so newer material starts a save of its own.
                  this.rotatedSaves.delete(ticket);
                }),
              this.registry.getBackoff(),
              (error) =>
                this.log.warn("rotated material was not saved; trying again", {
                  connectionId: this.id,
                  // The store's own message may quote the material it was writing.
                  error: causeOf(error),
                }),
              () =>
                woken.then(() => {
                  woken = sleeping();
                }),
              () => this.stopping,
            ),
          )
          .finally(() => {
            if (this.rotatedSaves.get(ticket) === save) this.rotatedSaves.delete(ticket);
          });
        return save.landed;
      },
    };
  }

  grants(): Record<GrantName, GrantState> {
    const out: Record<GrantName, GrantState> = {};
    out[this.descriptor.grant] = this.grantState();
    return out;
  }

  /** Null when the kind took back the access or holds nothing to take back;
   *  otherwise why it failed or did not answer in time, which is logged. The
   *  time limit covers resolving the material too. A take-back that runs out
   *  of time never calls the kind later, and the kind's signal aborts, so it
   *  changes nothing at the platform once the connection is gone. */
  private async takeBack(): Promise<string | null> {
    const onDisconnect = this.descriptor.onDisconnect;
    if (!onDisconnect) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = new AbortController();
    try {
      const held = await this.store.grantOf(this.id);
      if (!held?.credential) return null;
      const { material } = fromPersisted(held.credential, this.descriptor.auth);
      const taking = (async () => {
        const resolved = typeof material === "function" ? await material() : material;
        if (stop.signal.aborted) return;
        await onDisconnect(
          { material: resolved, profile: held.profile ?? {} },
          { signal: stop.signal },
        );
      })();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          stop.abort();
          reject(new Error(`no answer within ${TAKE_BACK_TIMEOUT_MS / 1000}s`));
        }, TAKE_BACK_TIMEOUT_MS);
      });
      await Promise.race([taking, timeout]);
      return null;
    } catch (err) {
      this.log.warn("could not take back access at the platform on disconnect", {
        connectionId: this.id,
        error: errMsg(err),
      });
      // An empty reason still says the take-back failed.
      return errMsg(err) || "the service gave no reason";
    } finally {
      clearTimeout(timer);
    }
  }

  async setWatchSubscribed(subscribed: boolean): Promise<void> {
    if (this.watchSubscribed === subscribed) return;
    this.watchSubscribed = subscribed;
    // Only the watch slot is affected; reconcile all (grant=undefined) is fine —
    // non-watch slots never depend on the subscription, so they no-op.
    const slot = this.slots.get("watch");
    if (!slot) return;
    const shouldBeUnlocked = this.unlocked(slot);
    const isUnlocked = slot.epoch !== null;
    if (shouldBeUnlocked && !isUnlocked) this.buildEpoch(slot, true);
    else if (!shouldBeUnlocked && isUnlocked) this.teardownEpoch(slot);
  }

  /** Faults reported through a Talker/Watcher start() fault channel. */
  private handleFault(slot: CapabilitySlot, err: StreamFault, source: Epoch): void {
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

  /** Faults thrown from act.invoke or inside withTalker. The caller still gets
   *  the original error; the grant hears the rejection in a turn. Any other
   *  thrown error is a plain application error. */
  private handleThrownFault(_slot: CapabilitySlot, err: unknown, source: Epoch): void {
    if (err instanceof CredentialRejected) this.reportRejected(source.token);
  }

  /** Disconnected: never touches grant state. Backoff, then rebuild the SAME
   *  epoch's instance with the grant's CURRENT live credentials (so a
   *  kit.persist that happened mid-run is reflected), swapping the
   *  current-instance slot so the public wrapper survives. No onUnlocked
   *  re-fire. Backoff resets on the next successful build+start after a full
   *  wait. */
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
    try {
      const capDef = this.descriptor.capabilities[slot.kind];
      if (!capDef) return;
      const kit = this.makeKit(epoch.token);
      // Read the CURRENT live credential, not the frozen epoch's: kit.persist
      // replaces it in place (no epoch rebuild), so a backoff rebuild must
      // pick up the post-persist material — otherwise write-through custody
      // (Baileys key rotation) is defeated on the next reconnect.
      const cred = this.cred;
      if (!cred) {
        // The grant went away under us (relock raced the wait) — abandon this
        // rebuild; the relock already tore the epoch down.
        this.log.warn("Disconnected rebuild missing live credential; abandoning", {
          connectionId: this.id,
          capability: slot.cap,
        });
        return;
      }
      const instance = capDef.build(cred, kit);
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

/** What failed, by the innermost error's name and code only: a store's
 *  message may quote what it was writing, such as a credential. */
function causeOf(err: unknown): string {
  let inner = err;
  while (inner instanceof Error && inner.cause instanceof Error) inner = inner.cause;
  if (!(inner instanceof Error)) return typeof inner;
  const { code } = inner as { code?: unknown };
  return typeof code === "string" ? `${inner.name} ${code}` : inner.name;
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

/** The mailbox a connection kind's changes go through: the kind and the kinds
 *  it excludes share one. */
function groupOf(connectionKind: string): string {
  return [connectionKind, ...(KIND_EXCLUDES[connectionKind] ?? [])].sort().join("+");
}
