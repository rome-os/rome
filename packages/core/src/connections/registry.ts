// Connection lifecycle registry. Vocabulary: docs/design/connections.md.

import { Effect, Layer, ManagedRuntime, Scheduler } from "effect";
import type { DrizzleTx } from "../db/index.js";
import { createLogger, type Logger } from "../logger.js";
import { type GroupActor, startGroupActor } from "./actor/group-actor.js";
import { isUnconnectedAccount } from "./unconnected-accounts.js";
import {
  type GrantAccount,
  type GrantRecord,
  type GrantValue,
  NO_GRANT,
  type PersistedCredential,
} from "./grant.js";
import {
  accountOf,
  brokenGrant,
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
  RenewalUnavailable,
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
  /** Told the id of the connection the grant ended, when the grant reached
   *  another account than the one that connection reaches. */
  onEnded?: (id: ConnectionId) => void;
  /** The grant comes from signing in to Rome. A sign-in never disturbs a
   *  connection (docs/adrs/sign-in-links-separate-from-provider-connections.md),
   *  so one that reaches another account grants nothing and leaves the
   *  connection as it is. */
  signIn?: boolean;
  /** The turn the caller holds on the kind's group, when it calls from inside
   *  one. */
  turn?: GroupTurn;
}

/** A turn on a connection group: while it lasts, the group runs nothing
 *  else. A registry call made inside a turn passes it, and then runs as part
 *  of the turn instead of waiting for the next one. */
export interface GroupTurn {
  readonly group: string;
  active: boolean;
}

export interface ConnectionRegistryDeps {
  repository: ConnectionsRepository;
  logger?: Logger;
  /** Injectable clock; defaults to `() => new Date()`. */
  clock?: () => Date;
  /** Backoff bounds for Disconnected rebuilds. */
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

/** How long a guardian's disconnect waits for each step before a kind takes
 *  back its access: a renewal in flight, the transports' drain, and the
 *  take-back at the platform. The kind's connection lock is held across all
 *  three, so a connect or disconnect of the same kind can wait about three
 *  times this. */
const TAKE_BACK_TIMEOUT_MS = 10 * 1000;

/** Fibers yield to each other on microtasks, not on Node's `setImmediate`
 *  as Effect does by default, so a test that fakes timers still sees a
 *  group's turns run. */
const FIBER_SCHEDULER = new Scheduler.MixedScheduler("async", (run) => {
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled) run();
  });
  return () => {
    cancelled = true;
  };
});

/** What a connection group's actor handles: a turn, whose `run` settles its
 *  caller, and whose `refuse` tells the caller it will never run. */
type GroupEvent = { type: "turn"; run: () => Promise<void>; refuse: (err: Error) => void };

/** Thrown by {@link ConnectionRegistry.ingest} for a connection that has
 *  opened no ingress: it is starting, or it is not running. */
export class IngressUnavailable extends Error {
  constructor(connectionId: string) {
    super(`Ingress is unavailable for connection "${connectionId}"`);
    this.name = "IngressUnavailable";
  }
}

export class ConnectionRegistry {
  private readonly store: ConnectionsRepository;
  private readonly log: Logger;
  private readonly clock: () => Date;
  private readonly backoff: { baseMs: number; maxMs: number };
  private readonly sleep: (ms: number) => Promise<void>;
  /** Raise a connection event to the subscriber. Called by the Connection,
   *  inside the transaction that saved it. */
  readonly raise: ConnectionEventHandler;

  private readonly descriptors = new Map<string, RegisteredDescriptor>();
  private readonly connections = new Map<ConnectionId, ConnectionImpl>();
  /** The connection a fix that reached another account started in place of
   *  each connection it ended, so a disconnect asked for before that fix
   *  finished ends the connection it started. */
  private readonly startedInPlaceOf = new WeakMap<ConnectionImpl, ConnectionImpl>();
  private readonly unlockHandlers: Record<Capability, Array<(conn: Connection) => void>> = {
    chat: [],
    act: [],
    watch: [],
  };
  private readonly ingressHandlers = new Map<ConnectionId, (input: unknown) => Promise<unknown>>();
  private readonly mailboxReaders = new Map<
    ConnectionId,
    (request: MailboxDelivery) => Promise<MailboxRead>
  >();
  private capabilityActivationPaused = false;
  /** Runs every Effect in Connections. It holds no services yet. */
  private readonly runtime = ManagedRuntime.make(
    Layer.succeed(Scheduler.Scheduler)(FIBER_SCHEDULER),
  );
  /** One actor per connection group: kinds joined by `excludes`. Each change
   *  to a group's connections runs as one turn on its actor, so changes to a
   *  kind, and to kinds that exclude each other, never interleave. */
  private readonly groups = new Map<string, GroupActor<GroupEvent>>();
  /** Turns whose work is running; stopping waits for them. */
  private readonly turnsRunning = new Set<Promise<void>>();
  /** True while {@link stopAll} runs: no turn starts meanwhile. */
  private stopping = false;

  constructor(deps: ConnectionRegistryDeps) {
    this.store = deps.repository;
    this.log = deps.logger ?? createLogger("connections");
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
   *  onUnlocked for each. Expired credentials are renewed once or degraded. */
  async load(options: { deferCapabilities?: boolean } = {}): Promise<void> {
    this.capabilityActivationPaused = options.deferCapabilities ?? false;
    const stored = await this.store.all();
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
      await conn.hydrate(rec.grant);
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

  capabilitiesMayActivate(): boolean {
    return !this.capabilityActivationPaused;
  }

  /** Mint a new Connection from a registered descriptor. Persists the record
   *  and makes sure its grant row exists ("unauthorized"). Refuses a connection kind
   *  that already holds a Connection; a grant asked for another account
   *  (`grant` with `another`) adds a second. */
  async connect(connectionKind: string, label?: string): Promise<Connection> {
    return this.inGroupTurn(connectionKind, async () => {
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
    return this.inGroupTurn(connectionKind, () => this.mint(connectionKind, label));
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
    await conn.hydrate(NO_GRANT);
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

  /** True while `conn` is still this registry's connection. */
  holds(conn: Connection): boolean {
    return this.connections.get(conn.id) === conn;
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
   *  counterpart to the adapter `stop()` loop. Epochs are torn down (each
   *  Talker/Watcher `stop()` is called and AWAITED); the store is untouched, so
   *  the next boot's `load()` rehydrates and rebuilds them.
   *
   *  Unlike relock teardown, this AWAITS each instance's `stop()` so a transport
   *  that drains asynchronously (grammy's `bot.stop()` letting in-flight sends /
   *  the long-poll finish) completes before the process moves on to telemetry
   *  flush and exit. */
  async stopAll(): Promise<void> {
    this.stopping = true;
    try {
      const actors = [...this.groups.values()];
      this.groups.clear();
      for (const actor of actors) {
        for (const event of await actor.stop()) event.refuse(new Error("Connections stopped"));
      }
      // Stopping an actor does not stop the work of a turn already running,
      // so its writes land before the capabilities stop.
      await Promise.allSettled(this.turnsRunning);
      for (const conn of this.connections.values()) {
        conn.stopRenewing();
        await conn.teardownAllAwaiting();
      }
    } finally {
      this.stopping = false;
    }
  }

  /** Stop every capability instance and delete the connection plus its grants.
   *
   *  `opts.inTx` is an optional caller participant (the `grant` seam,
   *  mirrored for teardown) enlisted in the SAME transaction as the connection/
   *  grant deletes, so a caller's cleanup can never be left stranded by a
   *  failure after the connection is already committed as deleted. The in-memory teardown (`teardownAll`) and map eviction run only
   *  AFTER that transaction commits. */
  async remove(
    id: ConnectionId,
    opts: { inTx?: (tx: DrizzleTx) => void; turn?: GroupTurn } = {},
  ): Promise<void> {
    const conn = this.connections.get(id);
    if (!conn) throw new Error(`unknown connection "${id}"`);
    await this.inGroupTurn(
      conn.connectionKind,
      async () => {
        const current = this.connections.get(id);
        if (!current) throw new Error(`unknown connection "${id}"`);
        this.store.transaction((tx) => {
          this.store.remove(tx, id);
          this.raise(tx, {
            kind: "disconnected",
            connection: { id, connectionKind: current.connectionKind },
          });
          opts.inTx?.(tx);
        });
        current.end();
        current.teardownAll();
        this.connections.delete(id);
      },
      opts.turn,
    );
  }

  /** End a connection, whatever its kind, as {@link ConnectionImpl.disconnectTakingBackInTurn}
   *  does. Runs in a turn of its group, so it never interleaves with a setup's
   *  terminal write. Answers why the platform may still hold the access, when
   *  taking it back failed; the connection ends either way. */
  async disconnect(id: ConnectionId): Promise<{ notTakenBack?: string }> {
    const conn = this.connections.get(id);
    if (!conn) throw new Error(`unknown connection "${id}"`);
    const grant = conn.descriptor.grant;
    return await this.inGroupTurn(conn.connectionKind, async () => {
      // A disconnect that ran while this one waited may have removed it. A
      // fix that reached another account while this one waited ended it and
      // started a connection to that account, and the guardian asked to take
      // away the access they were fixing, so this ends that connection.
      let current: ConnectionImpl | undefined = conn;
      while (current && this.connections.get(current.id) !== current) {
        current = this.startedInPlaceOf.get(current);
      }
      if (!current) return {};
      const notTakenBack = await current.disconnectTakingBackInTurn(grant);
      this.connections.delete(current.id);
      return notTakenBack === null ? {} : { notTakenBack };
    });
  }

  /** Commit grant revocation and the caller's cleanup together before stopping capabilities. */
  revoke(
    id: ConnectionId,
    grant: GrantName,
    opts: { inTx?: (tx: DrizzleTx) => void } = {},
  ): Promise<void> {
    const conn = this.connections.get(id);
    if (!conn) throw new Error(`unknown connection "${id}"`);
    return conn.revoke(grant, opts);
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
   *  consistent, so reconcile/boot brings the adapter up. That degraded state is
   *  never the "success and failure at once" a partial write produced.
   *
   *  `connectionId` addresses an existing connection (fails if it vanished
   *  mid-setup rather than resurrecting into `find()[0]`); omit it for an
   *  offerable placeholder (reuse the first existing connection of the connection kind,
   *  else mint one), or omit it with `opts.another` to mint another account of
   *  the connection kind whether or not it holds one. This owns the resolve/mint the
   *  manager's terminal write did inline before. */
  async giveGrant(
    connectionKind: string,
    connectionId: ConnectionId | undefined,
    grant: GrantName,
    credential: Credential,
    profile?: ProfileRecord,
    opts: GiveGrantOptions = {},
  ): Promise<Connection> {
    return this.inGroupTurn(
      connectionKind,
      () => this.giveGrantInTurn(connectionKind, connectionId, grant, credential, profile, opts),
      opts.turn,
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
    grant: GrantName,
    credential: Credential,
    profile: ProfileRecord | undefined,
    opts: GiveGrantOptions,
  ): Promise<Connection> {
    const registered = this.descriptors.get(connectionKind);
    const excluding = (registered?.descriptor.excludes ?? [])
      .flatMap((kind) => this.find(kind))
      .find((other) => other.state() !== null);
    if (excluding) {
      if (opts.signIn) return excluding;
      const label = (kind: string) => this.descriptors.get(kind)?.descriptor.label ?? kind;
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
    // A connection's account never changes. A grant that reaches another
    // account than the one `conn` reaches ends `conn` and starts a new
    // connection to that account, in the same transaction
    // (docs/design/connections.md).
    let ending: ConnectionImpl | undefined;
    if (registered && account && conn) {
      const held = (await this.store.grantOf(conn.id)) ?? NO_GRANT;
      if (reachesAnotherAccount(registered.descriptor, held, account)) {
        if (opts.signIn) return conn;
        // A grant that addresses no connection, on a kind that holds several
        // accounts, is adding an account: it mints beside the one it found.
        if (connectionId || !registered.descriptor.severalAccounts) ending = conn;
        conn = undefined;
      }
    }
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
    const commit = () => this.store.transaction(write);
    const logActivationFailure = (err: unknown) => {
      this.log.error("grant committed but adapter activation failed", {
        connectionKind,
        connectionId: id,
        grant,
        error: err instanceof Error ? err.message : String(err),
      });
    };

    // Committed — store + mapping are consistent. Bring the adapter live;
    // best-effort per the doc comment. A minted connection hydrates exactly as
    // it would at boot (rebuilds the epoch from the just-persisted grant); an
    // existing one commits and activates just this grant. This runs in a
    // turn, so a renewal still asking the platform for the old credential
    // finds it replaced and drops its answer.
    if (minting) {
      if (ending) {
        // The ended connection goes the way every disconnect goes; a renewal
        // still running for it finds its credential gone and revives nothing.
        // The new connection is written in the same transaction.
        await ending.disconnectInTurn(ending.descriptor.grant, { inTx: write });
        this.connections.delete(ending.id);
        opts.onEnded?.(ending.id);
      } else {
        commit();
      }
      try {
        conn = new ConnectionImpl(record, registered!.descriptor, this);
        this.connections.set(id, conn);
        if (ending) this.startedInPlaceOf.set(ending, conn);
        await conn.hydrate(grantValue);
      } catch (err) {
        logActivationFailure(err);
      }
    } else {
      await conn!.activateGrantInTurn(grant, credential, commit, logActivationFailure);
    }
    return conn as Connection;
  }

  /** Throws AccountAlreadyConnectedError when another Connection, of any kind,
   *  holds a grant in any state but "unauthorized" that reaches `account`. In
   *  a turn of the kind's group no grant of this kind can fill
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
    await this.inGroupTurn(conn.connectionKind, async () => {
      // A removal that ran while this waited ended the connection.
      if (this.connections.get(connectionId) !== conn) {
        throw new Error(`unknown connection "${connectionId}"`);
      }
      await conn.setWatchSubscribedInTurn(subscribed);
    });
  }

  /** Renew every authorized credential that expires within `withinMs`, before it
   *  lapses. A credential nothing reports as rejected (an OAuth token a separate
   *  process reads from its custody file) never reaches the fault-driven renew, so
   *  without this it would expire in place. Connections renew independently: one
   *  failure never stops the others. */
  async renewExpiring(withinMs: number): Promise<void> {
    await Promise.all(
      [...this.connections.values()].map((conn) =>
        conn.renewExpiring(withinMs).catch((err) => {
          this.log.error("expiring-credential renewal failed", {
            connectionId: conn.id,
            error: errMsg(err),
          });
        }),
      ),
    );
  }

  /** The kinds in the group of `connectionKind`: every kind it reaches
   *  through `excludes`, in either direction, so each kind is in exactly one
   *  group. */
  private membersOf(connectionKind: string): string[] {
    const members = new Set([connectionKind]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const { descriptor } of this.descriptors.values()) {
        const linked = [descriptor.connectionKind, ...(descriptor.excludes ?? [])];
        if (linked.some((kind) => members.has(kind)) && linked.some((kind) => !members.has(kind))) {
          for (const kind of linked) members.add(kind);
          grew = true;
        }
      }
    }
    return [...members].sort();
  }

  /** The actor of the group `connectionKind` belongs to, started on first use. */
  private groupOf(connectionKind: string): GroupActor<GroupEvent> {
    const members = this.membersOf(connectionKind);
    const key = members.join("+");
    let actor = this.groups.get(key);
    if (!actor) {
      actor = startGroupActor<GroupEvent>(
        this.runtime,
        (event) => Effect.promise(event.run),
        (cause) =>
          this.log.error("connection group actor failed", { group: key, cause: String(cause) }),
      );
      this.groups.set(key, actor);
    }
    return actor;
  }

  /** Run `work` as one turn on the group of `connectionKind`: it starts once
   *  every turn queued before it has ended, and nothing else changes the
   *  group's connections until it ends. Setups run a multi-step change in one
   *  turn, such as removing a leftover account or preparing a write and then
   *  giving the grant, and pass the turn to the registry calls they make
   *  inside it. With `held`, the caller is already inside that turn and `work`
   *  runs at once. A turn whose work fails ends like any other, and the
   *  failure goes back to this caller. */
  inGroupTurn<T>(
    connectionKind: string,
    work: (turn: GroupTurn) => Promise<T>,
    held?: GroupTurn,
  ): Promise<T> {
    const group = this.membersOf(connectionKind).join("+");
    if (held) {
      if (!held.active || held.group !== group) {
        return Promise.reject(new Error(`not inside a turn of connection group "${group}"`));
      }
      return work(held);
    }
    if (this.stopping) return Promise.reject(new Error("Connections stopped"));
    return new Promise<T>((resolve, reject) => {
      this.groupOf(connectionKind).post({
        type: "turn",
        run: () => {
          // Checked when the turn starts, not when it was posted: a stop
          // that began meanwhile refuses it, in every group.
          if (this.stopping) {
            reject(new Error("Connections stopped"));
            return Promise.resolve();
          }
          const turn: GroupTurn = { group, active: true };
          const running = (async () => {
            try {
              resolve(await work(turn));
            } catch (err) {
              reject(err);
            } finally {
              turn.active = false;
            }
          })();
          this.turnsRunning.add(running);
          return running.finally(() => this.turnsRunning.delete(running));
        },
        refuse: reject,
      });
    });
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
  getRepository(): ConnectionsRepository {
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
 * One connection instance. Owns the per-grant cached state, the capability
 * slots (grant epochs), and the AuthState surface. Reads and saves its grant
 * through the repository; builds/tears down capability instances as grants and
 * subscriptions change.
 */
class ConnectionImpl implements Connection {
  readonly auth: AuthState;

  /** What the connection's one grant is doing now; the repository is the
   *  source of truth, this mirror answers status() without a read. Changed
   *  only through {@link enter}, in a turn; the one exception is a
   *  capability saving rotated material (`kit.persist`), which can run while
   *  a turn waits on that capability to stop. */
  private phase: Phase = { tag: "unauthorized" };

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

  private get store(): ConnectionsRepository {
    return this.registry.getRepository();
  }

  /** Replace the kept grant with `next` of it, read and saved in one
   *  transaction. */
  private replaceGrant(next: (current: GrantValue) => GrantValue): Promise<void> {
    return this.store.update(this.id, (current) => ({ ...current, grant: next(current.grant) }));
  }
  private get log(): Logger {
    return this.registry.getLogger();
  }

  /** Take `rec`, the grant as it is kept, rehydrate its live credential
   *  (renewing or degrading an expired one), then build every currently-unlocked
   *  capability and fire onUnlocked. Runs at connect() (no grant held), at
   *  load() and at a grant that mints the connection. */
  async hydrate(rec: GrantValue): Promise<void> {
    for (const [name, scheme] of [[this.descriptor.grant, this.descriptor.auth] as const]) {
      if (rec.state === "unauthorized") {
        this.enter({ tag: "unauthorized" });
        continue;
      }
      if (rec.state === "degraded") {
        this.enter({ tag: "degraded" });
        continue;
      }
      const persisted = rec.credential;
      if (!persisted) {
        // Invariant violation (authorized without credential): treat as degraded.
        this.enter({ tag: "degraded" });
        continue;
      }
      const cred = fromPersisted(persisted, scheme);
      if (this.isExpired(cred)) {
        await this.renewOrDegradeAtLoad(name, scheme, cred);
      } else {
        this.enter({ tag: "authorized", cred, renewedOnce: false });
        // Boot rehydration re-materializes custody artifacts (the tmpfs token
        // file / shell auth) for an authorized grant — the container's tmpfs is
        // wiped on restart, so a persisted grant must re-emit its artifacts in
        // process at load, not from a separate pre-boot script.
        await this.syncCustody(name, cred);
      }
    }
    this.activateAvailableCapabilities();
  }

  activateAvailableCapabilities(): void {
    if (!this.registry.capabilitiesMayActivate()) return;
    for (const slot of this.slots.values()) {
      if (this.unlocked(slot) && !slot.epoch) this.buildEpoch(slot, /* fire */ true);
    }
  }

  /** Renew each authorized grant whose credential expires within `withinMs`.
   *  The platform is asked outside any turn, so a slow renewer holds up no
   *  grant or disconnect; the answer is applied in a turn. Unlike the fault-driven renew, a failure here does not degrade a credential
   *  that still works: it keeps the current one and the next pass retries. A
   *  renewer that can't answer (`RenewalUnavailable`) never degrades the grant,
   *  even once the credential has expired. Only a refusal (`fix`, or any
   *  other throw) degrades, and only an already-expired credential. */
  async renewExpiring(withinMs: number): Promise<void> {
    // Decided in a turn, like every change: a disconnect taking access back
    // holds its turn, so no renewal starts beside it. The renewal itself
    // runs after the turn, so `done` is awaited outside it.
    const started = await this.registry.inGroupTurn(this.connectionKind, async () => ({
      renewal: this.renewExpiringInTurn(withinMs),
    }));
    await started.renewal?.done;
  }

  private renewExpiringInTurn(withinMs: number): Renewal | undefined {
    const phase = this.phase;
    if (phase.tag === "renewing") return phase.renewal;
    if (phase.tag !== "authorized" || !this.expiresWithin(withinMs)) return undefined;
    return this.startRenewing(phase, undefined);
  }

  /** True when the live credential expires within `withinMs`, or carries an
   *  expiry that is not a valid date, which a renewal can repair. */
  private expiresWithin(withinMs: number): boolean {
    const cred = this.liveCred();
    if (!cred || cred.expiresAt === "never") return false;
    return !(cred.expiresAt.getTime() > this.registry.now().getTime() + withinMs);
  }

  /** The one way the grant changes in memory. Leaving a renewal cancels it:
   *  its answer will not apply, and its waiters are let go now. */
  private enter(next: Phase): void {
    const left = this.phase;
    this.phase = next;
    if (left.tag === "renewing" && !(next.tag === "renewing" && next.renewal === left.renewal)) {
      left.renewal.cancel();
    }
  }

  /** The grant's state as callers see it. */
  private grantState(): GrantState {
    switch (this.phase.tag) {
      case "authorized":
      case "renewing":
        return "authorized";
      case "degraded":
        return "degraded";
      default:
        return "unauthorized";
    }
  }

  /** The credential capabilities use, while the grant is authorized. */
  private liveCred(): Credential | undefined {
    const phase = this.phase;
    return phase.tag === "authorized" || phase.tag === "renewing" ? phase.cred : undefined;
  }

  /** Enter `renewing` from `from`: ask the platform outside any turn, then
   *  apply the answer in a turn, only while this renewal is still the phase. */
  private startRenewing(
    from: Extract<Phase, { tag: "authorized" }>,
    fault: Fault | undefined,
  ): Renewal {
    const grant = this.descriptor.grant;
    // The renewal's context covers only the platform call: once the
    // platform answers there is nothing left to cancel, and applying the
    // answer is a turn like any other.
    let answered = false;
    const answer = askRenewal(this.descriptor.auth, from.cred).then((answer) => {
      answered = true;
      if (answer.kind === "threw" || answer.kind === "unavailable") {
        this.log.warn("renewal did not renew", {
          connectionId: this.id,
          grant,
          answer: answer.kind,
          error: errMsg(answer.error),
        });
      }
      return answer;
    });
    let letGo!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const cancel = () => {
      if (!answered) letGo();
    };
    const applied = answer.then((settled) =>
      this.registry.inGroupTurn(this.connectionKind, async () => {
        const phase = this.phase;
        if (phase.tag !== "renewing" || phase.renewal !== renewal) return;
        try {
          await this.applyAnswerInTurn(phase, settled);
        } catch (err) {
          // A failed write leaves the renewal behind it; the renewal counts
          // as tried, so a fault's next rejection breaks the grant.
          if (this.phase.tag === "renewing" && this.phase.renewal === renewal) {
            this.enter({
              tag: "authorized",
              cred: phase.cred,
              renewedOnce: phase.renewedOnce || phase.fault !== undefined,
            });
          }
          throw err;
        }
      }),
    );
    const renewal: Renewal = { answer, cancel, done: Promise.race([applied, cancelled]) };
    this.enter({ tag: "renewing", cred: from.cred, renewedOnce: from.renewedOnce, renewal, fault });
    return renewal;
  }

  /** Apply what the platform answered the current renewal. A renewal a
   *  capability's rejection started or joined is that fault's one renewal:
   *  a refusal breaks the grant. A timed one only breaks an expired
   *  credential, and an answer of unavailable never breaks. Runs in a turn. */
  private async applyAnswerInTurn(
    phase: Extract<Phase, { tag: "renewing" }>,
    answer: RenewAnswer,
  ): Promise<void> {
    const grant = this.descriptor.grant;
    const fault = phase.fault;
    const kept = { tag: "authorized" as const, cred: phase.cred, renewedOnce: phase.renewedOnce };
    if (fault && !fault.stillCurrent()) {
      // The capability that reported it is gone; its renewal counts as tried.
      this.enter({ ...kept, renewedOnce: true });
      return;
    }
    switch (answer.kind) {
      case "renewed":
        return this.applyRenewedInTurn(answer.credential, phase.renewedOnce || fault !== undefined);
      case "unavailable":
        // No answer means no authority to break the grant or spend its one
        // fault-driven renewal.
        this.enter(kept);
        return;
      case "fix":
      case "threw":
        if (fault) {
          const why =
            answer.kind === "fix"
              ? `renew returned fix (${fault.reason})`
              : `renew threw (${fault.reason}): ${errMsg(answer.error)}`;
          return this.degradeInTurn(grant, why, fault.stillCurrent);
        }
        // Only an expired credential breaks: one that still works is kept,
        // and the next pass tries again.
        if (this.isExpired(phase.cred)) {
          return this.degradeInTurn(grant, "credential expired and renew failed", () => true);
        }
        this.enter(kept);
        return;
    }
  }

  /** Save a renewed credential and use it. Runs in a turn. */
  private async applyRenewedInTurn(renewed: Credential, renewedOnce: boolean): Promise<void> {
    const now = this.registry.now();
    await this.replaceGrant((current) => renewedGrant(current, renewed, now));
    this.enter({ tag: "authorized", cred: renewed, renewedOnce });
    this.reconcile(this.descriptor.grant);
    await this.syncCustody(this.descriptor.grant, renewed);
  }

  /** Stop the renewal still running, so none applies after a stop. The
   *  grant stays as it is kept. */
  stopRenewing(): void {
    const phase = this.phase;
    if (phase.tag === "renewing") {
      this.enter({ tag: "authorized", cred: phase.cred, renewedOnce: phase.renewedOnce });
    }
  }

  /** The connection was deleted: nothing it started applies any more. */
  end(): void {
    this.enter({ tag: "ended" });
  }

  /** At-load expired-credential handling: renew once, else degrade. */
  private async renewOrDegradeAtLoad(
    name: GrantName,
    scheme: AuthScheme,
    cred: Credential,
  ): Promise<void> {
    let renewed: Credential | "needs-fix";
    try {
      renewed = await scheme.renew(cred);
    } catch (err) {
      if (err instanceof RenewalUnavailable) {
        // The renewer couldn't answer (offline at boot, a Rome Cloud deploy).
        // Keep the grant on its expired credential; the renewal pass retries.
        this.log.warn("expired credential could not renew at load; will retry", {
          connectionId: this.id,
          grant: name,
          error: errMsg(err),
        });
        this.enter({ tag: "authorized", cred, renewedOnce: false });
        await this.syncCustody(name, cred);
        return;
      }
      // Load runs before any epoch exists — nothing can supersede this flow.
      await this.degradeInTurn(name, `renew threw at load: ${errMsg(err)}`, () => true);
      return;
    }
    if (renewed === "needs-fix") {
      await this.degradeInTurn(name, "renew returned fix at load", () => true);
      return;
    }
    // Store first (the store is authoritative) — consistent with the
    // fault-driven renew path.
    const now = this.registry.now();
    await this.replaceGrant((current) => renewedGrant(current, renewed, now));
    this.enter({ tag: "authorized", cred: renewed, renewedOnce: false });
    await this.syncCustody(name, renewed);
  }

  private isExpired(cred: Credential): boolean {
    return cred.expiresAt !== "never" && cred.expiresAt.getTime() <= this.registry.now().getTime();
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
    const grant = this.descriptor.grant;
    const cred = this.liveCred();
    if (!cred) {
      this.log.error("buildEpoch missing live credential", {
        connectionId: this.id,
        capability: slot.cap,
        grant,
      });
      return;
    }
    const kit = this.makeKit();
    const capDef = this.descriptor.capabilities[slot.kind];
    if (!capDef) return;
    const instance = capDef.build(cred, kit);
    const epoch: Epoch = {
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
  async teardownAllAwaiting(): Promise<void> {
    for (const slot of this.slots.values()) {
      const epoch = slot.epoch;
      if (!epoch) continue;
      epoch.dead = true;
      epoch.backoffGen++; // cancel any in-flight backoff loop
      await this.stopInstanceAwaiting(slot, epoch);
      slot.epoch = null;
      slot.messageHandlers = [];
      slot.eventHandlers = [];
    }
  }

  /** Tear down every capability at once, then wait, at most `ms`, for every
   *  stop() to drain, including those of transports retired earlier. No capability is live once it returns. Answers false
   *  when a drain ran out of time; it goes on alone. */
  private async teardownAllWithin(ms: number): Promise<boolean> {
    // A transport an earlier rebuild retired may still be draining.
    const stopping: Promise<void>[] = [...this.retiring];
    for (const slot of this.slots.values()) {
      const epoch = slot.epoch;
      if (!epoch) continue;
      epoch.dead = true;
      epoch.backoffGen++; // cancel any in-flight backoff loop
      slot.epoch = null;
      slot.messageHandlers = [];
      slot.eventHandlers = [];
      stopping.push(this.stopInstanceAwaiting(slot, epoch));
    }
    return await within(Promise.all(stopping), ms);
  }

  /** Re-evaluate every capability that needs `grant` (or all, when grant is
   *  undefined — e.g. subscription change touching watch). Locked→unlocked
   *  builds a fresh epoch (fires onUnlocked); unlocked→locked tears down;
   *  still-unlocked with a NEW credential set rebuilds (stop then build, fires).
   *  kit.persist does NOT route here — it never rebuilds. */
  private reconcile(grant: GrantName | undefined): void {
    if (!this.registry.capabilitiesMayActivate()) return;
    for (const slot of this.slots.values()) {
      if (grant !== undefined && !slot.needs.includes(grant)) continue;
      const shouldBeUnlocked = this.unlocked(slot);
      const isUnlocked = slot.epoch !== null;
      if (shouldBeUnlocked && !isUnlocked) {
        this.buildEpoch(slot, /* fire */ true);
      } else if (!shouldBeUnlocked && isUnlocked) {
        this.teardownEpoch(slot);
      } else if (shouldBeUnlocked && isUnlocked) {
        // Still unlocked but a grant in `needs` got a NEW credential — rebuild.
        this.teardownEpoch(slot);
        this.buildEpoch(slot, /* fire */ true);
      }
    }
  }

  /** The kit a capability's build() gets. persist writes the connection's one
   *  grant. */
  private makeKit(): RuntimeKit {
    return {
      connectionId: this.id,
      registerIngress: (handler) => this.registry.registerIngress(this.id, handler),
      registerMailboxReader: (read) => this.registry.registerMailboxReader(this.id, read),
      persist: (material: SecretRecord) => this.persistMaterial(material),
    };
  }

  /** Write-through custody: update the grant's stored credential material in
   *  place, and the in-memory Credential so the NEXT build sees it. No epoch
   *  rebuild, no state change, no onUnlocked. Store first (the store
   *  is authoritative): a failed durable write throws before the in-memory
   *  swap, so the mirror keeps the prior material — the next build
   *  cannot see a rotation that never persisted. */
  private async persistMaterial(material: SecretRecord): Promise<void> {
    const current = this.liveCred();
    const expiresAt = current?.expiresAt ?? "never";
    const next: Credential = { material, expiresAt };
    await this.replaceGrant((current) => ({
      ...current,
      credential: toPersisted(next),
    }));
    const phase = this.phase;
    // A renewal of the old material no longer applies.
    if (phase.tag === "authorized" || phase.tag === "renewing") {
      this.enter({ tag: "authorized", cred: next, renewedOnce: phase.renewedOnce });
    }
  }

  /** Materialize a grant's custody artifacts (token files, shell auth) from its
   *  live credential material + persisted profile. Fire-and-forget: a failure is
   *  logged and swallowed so it can never fail the transition that triggered it —
   *  the store is authoritative and the next transition or boot re-syncs. No-op
   *  for a descriptor with no custody, or an external-custody credential (a
   *  function material has no on-disk secret to mirror). Reads the profile from
   *  the store, which was just written in the same transition, so custody always
   *  reflects the current grant outcome. */
  private async syncCustody(grant: GrantName, cred: Credential): Promise<void> {
    const custody = this.descriptor.custody;
    if (!custody || typeof cred.material === "function") return;
    const material = cred.material;
    try {
      const grant = await this.store.grantOf(this.id);
      await custody.sync(material, grant?.profile ?? {});
    } catch (err) {
      this.log.warn("custody sync failed", {
        connectionId: this.id,
        grant,
        error: errMsg(err),
      });
    }
  }

  /** Clear a grant's custody artifacts (revoke or degrade). Fire-and-forget with
   *  the same swallow-and-log discipline as {@link syncCustody}. */
  private async clearCustody(grant: GrantName): Promise<void> {
    const custody = this.descriptor.custody;
    if (!custody) return;
    try {
      await custody.clear();
    } catch (err) {
      this.log.warn("custody clear failed", {
        connectionId: this.id,
        grant,
        error: errMsg(err),
      });
    }
  }

  /** The scheme of `grant`, or undefined when it is not the connection's grant. */
  private schemeOf(grant: GrantName): AuthScheme | undefined {
    return grant === this.descriptor.grant ? this.descriptor.auth : undefined;
  }

  grants(): Record<GrantName, GrantState> {
    const out: Record<GrantName, GrantState> = {};
    for (const name of [this.descriptor.grant]) {
      out[name] = this.grantState();
    }
    return out;
  }

  /** Write a grant with `commit` and start using `cred`. Runs in a turn, so
   *  nothing else changes the grant meanwhile; a renewal still running for
   *  the old credential finds it replaced and drops its answer. A failed
   *  write throws to the caller; a failed activation goes to
   *  `onActivationError` (the grant is durable either way). */
  async activateGrantInTurn(
    grant: GrantName,
    cred: Credential,
    commit: () => void,
    onActivationError: (err: unknown) => void,
  ): Promise<void> {
    commit();
    try {
      await this.activateGrantInMemory(grant, cred);
    } catch (err) {
      onActivationError(err);
    }
  }

  private async activateGrantInMemory(grant: GrantName, cred: Credential): Promise<void> {
    this.enter({ tag: "authorized", cred, renewedOnce: false });
    this.reconcile(grant);
    await this.syncCustody(grant, cred);
  }

  revoke(grant: GrantName, opts: { inTx?: (tx: DrizzleTx) => void } = {}): Promise<void> {
    return this.registry.inGroupTurn(this.connectionKind, async () => {
      // A disconnect or removal that ran while this waited ended it.
      if (this.phase.tag === "ended") throw new Error(`unknown connection "${this.id}"`);
      await this.revokeInTurn(grant, opts);
    });
  }

  /** The guardian's disconnect. Runs in a turn, so no grant, revoke or
   *  renewal answer lands beside it. For a kind with a take-back, a renewal
   *  still asking the platform is waited for (at most
   *  {@link TAKE_BACK_TIMEOUT_MS}), so a token it mints is the one taken back.
   *  Then: stop every capability and let it drain (at most
   *  {@link TAKE_BACK_TIMEOUT_MS}), so a live transport never meets the token
   *  being revoked; ask the kind to take back at the platform what the grant
   *  gave (`onDisconnect`, at most {@link TAKE_BACK_TIMEOUT_MS}); then remove
   *  the connection as {@link disconnectInTurn} does. A kind with nothing to
   *  take back waits for nothing.
   *
   *  The take-back comes before the delete so that Rome never forgets a token
   *  the platform still honours: an instance that dies between the two keeps
   *  the connection with a revoked token, which reads broken and disconnects
   *  again cleanly. The cost is that a failed write, after a take-back that
   *  worked, leaves the same broken connection: it reads broken, its
   *  capabilities stay stopped, and the error is thrown. Answers why the
   *  take-back failed or may not hold, or null. */
  async disconnectTakingBackInTurn(grant: GrantName): Promise<string | null> {
    if (this.descriptor.onDisconnect === undefined) {
      await this.disconnectInTurn(grant, {});
      return null;
    }
    const renewal = this.phase.tag === "renewing" ? this.phase.renewal : undefined;
    const answer = renewal ? await settledWithin(renewal.answer, TAKE_BACK_TIMEOUT_MS) : null;
    const renewalWaitedOut = renewal !== undefined && answer === null;
    const minted = answer?.kind === "renewed" ? answer.credential : undefined;
    if (!(await this.teardownAllWithin(TAKE_BACK_TIMEOUT_MS))) {
      this.log.warn("a transport did not stop in time; taking back access anyway", {
        connectionId: this.id,
      });
    }
    const failed = await this.takeBack(minted);
    // A renewal still running may yet mint a token the take-back never saw,
    // so the guardian is warned even when the take-back worked.
    const notTakenBack =
      failed ??
      (renewalWaitedOut
        ? "a renewal of the token was still running, so a token it mints may still work"
        : null);
    try {
      await this.disconnectInTurn(grant, {});
    } catch (err) {
      if (failed === null) await this.keepBrokenAfterTakeBack(grant);
      else this.reconcile(grant);
      throw err;
    }
    return notTakenBack;
  }

  /** After a take-back that worked and a delete that failed: the connection
   *  is kept, so the guardian can disconnect again, but it reads broken and
   *  its capabilities stay stopped, since the platform no longer honours its
   *  credential. If even that write fails, the grant is broken in memory. */
  private async keepBrokenAfterTakeBack(grant: GrantName): Promise<void> {
    try {
      await this.degradeInTurn(
        grant,
        "access was taken back, but the disconnect was not saved",
        () => true,
      );
    } catch (err) {
      this.log.warn("could not mark a taken-back grant broken", {
        connectionId: this.id,
        error: errMsg(err),
      });
      this.enter({ tag: "degraded" });
    }
  }

  /** Null when the kind took back the access or holds nothing to take back;
   *  otherwise why it failed or did not answer in time, which is logged. The
   *  time limit covers resolving the material too. A take-back that runs out
   *  of time never calls the kind later, and the kind's signal aborts, so it
   *  changes nothing at the platform once the connection is gone. */
  private async takeBack(minted: Credential | undefined): Promise<string | null> {
    const onDisconnect = this.descriptor.onDisconnect;
    if (!onDisconnect) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = new AbortController();
    try {
      const held = await this.store.grantOf(this.id);
      if (!held?.credential && !minted) return null;
      // A renewal that answered during the disconnect minted the newest
      // token, which is the one the platform honours.
      const { material } = minted ?? fromPersisted(held!.credential!, this.descriptor.auth);
      const taking = (async () => {
        const resolved = typeof material === "function" ? await material() : material;
        if (stop.signal.aborted) return;
        await onDisconnect(
          { material: resolved, profile: held?.profile ?? {} },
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

  /** Remove this connection and its grant in one transaction that raises
   *  disconnected, then drop the grant in memory, stop every capability and
   *  clear the custody artifacts. `opts.inTx` joins the transaction, so a fix
   *  that reaches another account writes the new connection with it. The
   *  store comes first, so a failed write throws with nothing changed in
   *  memory. Runs in a turn. */
  async disconnectInTurn(
    grant: GrantName,
    opts: { inTx?: (tx: DrizzleTx) => void },
  ): Promise<void> {
    const connection = { id: this.id, connectionKind: this.connectionKind };
    this.store.transaction((tx) => {
      this.store.remove(tx, this.id);
      this.registry.raise(tx, { kind: "disconnected", connection });
      opts.inTx?.(tx);
    });
    this.enter({ tag: "ended" });
    this.teardownAll();
    await this.clearCustody(grant);
  }

  private async revokeInTurn(
    grant: GrantName,
    opts: { inTx?: (tx: DrizzleTx) => void },
  ): Promise<void> {
    const scheme = this.schemeOf(grant);
    if (!scheme) throw new Error(`connection "${this.id}" has no grant "${grant}"`);
    // Store first (the store is authoritative): a failed durable
    // write propagates to the caller with nothing revoked in memory — the grant
    // stays authorized and its epoch alive.
    // A revoked grant holds nothing, so it carries no stale identity.
    const connection = { id: this.id, connectionKind: this.connectionKind };
    await this.store.update(
      this.id,
      (current) => ({ ...current, grant: NO_GRANT }),
      (tx) => {
        this.registry.raise(tx, { kind: "revoked", connection });
        opts.inTx?.(tx);
      },
    );
    this.enter({ tag: "unauthorized" });
    this.reconcile(grant);
    await this.clearCustody(grant);
  }

  /** Runs in a turn. */
  async setWatchSubscribedInTurn(subscribed: boolean): Promise<void> {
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
    // A fault callback can outlive its epoch: transports fire terminal errors
    // from in-flight work while teardown's stopInstance is still draining.
    // Acting on a fault from a discarded epoch would mutate grant state the
    // discard already settled (e.g. flipping a revoked grant unauthorized→
    // degraded), so only the CURRENT, live epoch's faults run the grant flow.
    if (source.dead || slot.epoch !== source) return;
    if (err instanceof Disconnected) {
      this.runFaultFlow(slot, "Disconnected", this.handleDisconnected(slot, err));
      return;
    }
    this.runFaultFlow(slot, "CredentialRejected", this.handleCredentialRejected(slot, err, source));
  }

  /** Faults thrown from act.invoke or inside withTalker. The caller still gets
   *  the original error; the grant flow runs async. */
  private handleThrownFault(slot: CapabilitySlot, err: unknown, source: Epoch): void {
    if (source.dead || slot.epoch !== source) return; // see handleFault
    if (err instanceof CredentialRejected) {
      this.runFaultFlow(
        slot,
        "CredentialRejected",
        this.handleCredentialRejected(slot, err, source),
      );
    }
    // Any other thrown error is a plain application error — not our concern.
  }

  /** Fire-and-forget a fault-driven grant flow, catching any rejection (e.g. a
   *  transient store write failure inside renew/degrade). Without this a
   *  rejected store write would surface as an unhandled promise rejection and,
   *  under Node's default --unhandled-rejections=throw, crash the host. A store
   *  blip must degrade gracefully, not take the process down. */
  private runFaultFlow(slot: CapabilitySlot, kind: string, flow: Promise<void>): void {
    void flow.catch((err) => {
      this.log.error("fault flow failed", {
        connectionId: this.id,
        capability: slot.cap,
        fault: kind,
        error: errMsg(err),
      });
    });
  }

  /** Resolve the suspect grant(s) and run renew-once-then-degrade on each. */
  private async handleCredentialRejected(
    slot: CapabilitySlot,
    err: CredentialRejected,
    source: Epoch,
  ): Promise<void> {
    // A grant can land while this flow waits on the platform or for a turn,
    // tearing down `source` and building a fresh epoch on a fresh credential.
    // Every write below runs in a turn and first checks this predicate, so a
    // superseded fault never breaks the fresh grant.
    const stillCurrent = () => !source.dead && slot.epoch === source;
    const targets = err.grant !== undefined ? [err.grant] : [this.descriptor.grant];
    for (const grant of targets) {
      // Decided in a turn; the renewal it starts is awaited outside it.
      const started = await this.registry.inGroupTurn(this.connectionKind, async () => ({
        renewal: await this.renewOnceOrDegradeInTurn(grant, err, stillCurrent),
      }));
      await started.renewal?.done;
    }
  }

  /** Renew once, then break on the next rejection. `stillCurrent` reports
   *  whether the faulting epoch is still the slot's live epoch; once it turns
   *  false the flow changes nothing. */
  private async renewOnceOrDegradeInTurn(
    grant: GrantName,
    cause: CredentialRejected,
    stillCurrent: () => boolean,
  ): Promise<Renewal | undefined> {
    if (!stillCurrent() || !this.schemeOf(grant)) return undefined;
    const phase = this.phase;
    // Another report of a fault already being renewed.
    if (phase.tag === "renewing" && phase.fault) return phase.renewal;
    if (phase.tag !== "authorized" && phase.tag !== "renewing") {
      await this.degradeInTurn(grant, "credential rejected with no live credential", stillCurrent);
      return undefined;
    }
    // Already renewed since last grant → degrade instead of renewing again.
    if (phase.renewedOnce) {
      await this.degradeInTurn(grant, `credential rejected again: ${cause.message}`, stillCurrent);
      return undefined;
    }
    const fault = { reason: `credential rejected: ${cause.message}`, stillCurrent };
    if (phase.tag === "renewing") {
      // Join the timed renewal: its answer counts as this fault's renewal.
      this.enter({ ...phase, fault });
      return phase.renewal;
    }
    return this.startRenewing(phase, fault);
  }

  /** Break the connection: save its grant degraded with `reason`, raising
   *  broken, then relock every capability that needs it. The stored credential
   *  is kept, inert, until a fix replaces it. Only the in-memory live
   *  credential is dropped, so nothing can use it.
   *
   *  Runs in a turn, so no grant or revoke can land between the `stillCurrent`
   *  check and the write. The store comes first, so a failed write throws
   *  before any in-memory change, and the next rejection retries. Load runs
   *  before any turn and passes `() => true`. */
  private async degradeInTurn(
    grant: GrantName,
    reason: string,
    stillCurrent: () => boolean,
  ): Promise<void> {
    if (!stillCurrent()) return;
    const now = this.registry.now();
    const connection = { id: this.id, connectionKind: this.connectionKind };
    await this.store.update(
      this.id,
      (current) => ({ ...current, grant: brokenGrant(current.grant, reason, now) }),
      (tx) => this.registry.raise(tx, { kind: "broken", connection, reason }),
    );
    this.enter({ tag: "degraded" });
    for (const slot of this.slots.values()) {
      if (slot.needs.includes(grant) && slot.epoch) this.teardownEpoch(slot);
    }
    this.log.warn("grant degraded", { connectionId: this.id, grant, reason });
    // Clear the grant's custody artifacts: an out-of-process consumer must lose
    // the dead token rather than keep retrying it until the guardian reconnects.
    await this.clearCustody(grant);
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
      const kit = this.makeKit();
      // Read the CURRENT live credential, not the frozen epoch.creds: kit.persist
      // replaces the live credential in place (no epoch rebuild), so a backoff
      // rebuild must pick up the post-persist material — otherwise write-through
      // custody (Baileys key rotation) is defeated on the next reconnect.
      const grant = this.descriptor.grant;
      const cred = this.liveCred();
      if (!cred) {
        // The grant went away under us (relock raced the wait) — abandon this
        // rebuild; the relock already tore the epoch down.
        this.log.warn("Disconnected rebuild missing live credential; abandoning", {
          connectionId: this.id,
          capability: slot.cap,
          grant,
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
  revoke(grant: GrantName): Promise<void> {
    return this.conn.revoke(grant);
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** What a platform answered a renewal. */
type RenewAnswer =
  | { kind: "renewed"; credential: Credential }
  | { kind: "fix" }
  | { kind: "threw"; error: unknown }
  | { kind: "unavailable"; error: unknown };

/** A credential rejection a capability reported: why, and whether the
 *  capability that reported it is still the live one. */
interface Fault {
  reason: string;
  stillCurrent: () => boolean;
}

/** What a connection's grant is doing. `renewing` carries the renewal
 *  running for `cred`, and the fault it answers when a capability reported
 *  the credential rejected. `renewedOnce` is set once a fault has had its
 *  one renewal since the last grant. */
type Phase =
  | { tag: "unauthorized" }
  | { tag: "authorized"; cred: Credential; renewedOnce: boolean }
  | {
      tag: "renewing";
      cred: Credential;
      renewedOnce: boolean;
      renewal: Renewal;
      fault: Fault | undefined;
    }
  | { tag: "degraded" }
  | { tag: "ended" };

/** A renewal of one grant: `answer` settles when the platform answers, and
 *  `done` once that answer is applied, or the renewal is cancelled. */
interface Renewal {
  answer: Promise<RenewAnswer>;
  done: Promise<void>;
  cancel: () => void;
}

async function askRenewal(scheme: AuthScheme, cred: Credential): Promise<RenewAnswer> {
  try {
    const renewed = await scheme.renew(cred);
    return renewed === "needs-fix" ? { kind: "fix" } : { kind: "renewed", credential: renewed };
  } catch (error) {
    return error instanceof RenewalUnavailable
      ? { kind: "unavailable", error }
      : { kind: "threw", error };
  }
}

/** `work`'s value if it settles within `ms`, else null. */
async function settledWithin<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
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
