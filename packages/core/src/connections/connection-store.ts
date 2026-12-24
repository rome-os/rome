// The store under the connection state machine. Vocabulary:
// docs/design/connections.md.

import type { DrizzleTx, SqliteExec } from "../db/index.js";
import type { Logger } from "../logger.js";
import type { GrantAccount } from "./grant.js";
import type { ConnectionsRepository, StoredConnection } from "./repository.js";
import type { ConnectionId, GrantCustody, SecretRecord } from "./types.js";

/**
 * Connections as the registry keeps them: the repository, plus the copies of a
 * credential that a consumer outside Rome's process reads (a kind's
 * `custody`: GitHub's token file and shell auth). The
 * registry only decides what to save; each committed save brings the copies
 * in step with it, so they never run ahead of the database.
 *
 * A kind's copies follow what is saved for every kind that shares its custody:
 * written from their connections, cleared when none of those has an authorized
 * grant with a credential kept inline. A failed copy is logged and never fails the save; the next save of the kind,
 * or the next boot, brings it in step again.
 */
export class ConnectionStore implements ConnectionsRepository {
  /** What a transaction now running saved or removed: the kinds whose copies
   *  follow once it commits, and what it saw of each connection, kept only if
   *  it commits. Transactions are synchronous, so it holds one at a time. */
  private touched = new Set<string>();
  private staged = new Map<ConnectionId, { kind: string; held: boolean } | null>();
  /** Each connection seen: its kind, and whether it holds a grant, working or
   *  broken. Only a save or removal that gives, changes or ends one moves the
   *  copies. */
  private readonly seen = new Map<ConnectionId, { kind: string; held: boolean }>();
  /** One chain per custody, so two writes of its copies never interleave. */
  private readonly chains = new Map<GrantCustody, Promise<void>>();
  /** Custodies whose copies were removed and not written since. */
  private readonly cleared = new Set<GrantCustody>();

  constructor(
    private readonly repository: ConnectionsRepository,
    private readonly custodyOf: (connectionKind: string) => GrantCustody | undefined,
    private readonly log: Logger,
  ) {}

  async all(): Promise<StoredConnection[]> {
    const stored = await this.repository.all();
    for (const connection of stored) this.see(connection);
    return stored;
  }

  get = (id: ConnectionId) => this.repository.get(id);
  grantOf = (id: ConnectionId) => this.repository.grantOf(id);
  reaching = (account: GrantAccount, exceptId: ConnectionId) =>
    this.repository.reaching(account, exceptId);
  heldWithoutAccount = (exceptId?: ConnectionId) => this.repository.heldWithoutAccount(exceptId);
  privateStateOf = (id: ConnectionId, grantEpoch: string | null) =>
    this.repository.privateStateOf(id, grantEpoch);
  savePrivateState = (id: ConnectionId, grantEpoch: string | null, state: SecretRecord) =>
    this.repository.savePrivateState(id, grantEpoch, state);

  /** Runs `fn` in one transaction and brings the copies of the kinds it saved
   *  in step without waiting for them; {@link commit} waits. */
  transaction<T>(fn: (tx: DrizzleTx) => T): T {
    const [result, kinds] = this.run(fn);
    void this.follow(kinds);
    return result;
  }

  /** Runs `fn` in one transaction, then brings the copies of the kinds it
   *  saved in step with what it committed. */
  async commit<T>(fn: (tx: DrizzleTx) => T): Promise<T> {
    const [result, kinds] = this.run(fn);
    await this.follow(kinds);
    return result;
  }

  save(exec: SqliteExec, connection: StoredConnection): void {
    this.repository.save(exec, connection);
    const held = isHeld(connection);
    if (held || this.seenNow(connection.id)?.held) this.touched.add(connection.connectionKind);
    this.staged.set(connection.id, { kind: connection.connectionKind, held });
  }

  remove(exec: SqliteExec, id: ConnectionId): void {
    this.repository.remove(exec, id);
    const was = this.seenNow(id);
    if (was?.held) this.touched.add(was.kind);
    this.staged.set(id, null);
  }

  async update(
    id: ConnectionId,
    next: (current: StoredConnection) => StoredConnection,
    inTx?: (tx: DrizzleTx) => void,
  ): Promise<void> {
    let saved: StoredConnection | undefined;
    let copied = false;
    await this.repository.update(
      id,
      (current) => {
        saved = next(current);
        copied = sameCopies(current, saved);
        return saved;
      },
      inTx,
    );
    if (!saved) return;
    this.see(saved);
    // A change the copies do not show, such as the account a boot pass
    // records, writes none. The copies follow without being waited for, as
    // after a transaction; settled() waits.
    if (!copied) void this.follow(new Set([saved.connectionKind]));
  }

  /** Brings the copies of every kind in `kinds` in step with what is kept,
   *  as boot does: written again where a restart wiped them, cleared where a
   *  stop came between a save and its copies. */
  restore(kinds: Iterable<string>): Promise<void> {
    return this.follow(new Set(kinds));
  }

  /** Settles once every copy asked for so far is written or cleared. */
  async settled(): Promise<void> {
    await Promise.all(this.chains.values());
  }

  /** Settles once every copy of `connectionKind` asked for so far is written
   *  or cleared. */
  async settledFor(connectionKind: string): Promise<void> {
    const custody = this.custodyOf(connectionKind);
    if (custody) await this.chains.get(custody);
  }

  private see(connection: StoredConnection): void {
    this.seen.set(connection.id, { kind: connection.connectionKind, held: isHeld(connection) });
  }

  /** What the store knows of `id`, counting the running transaction. */
  private seenNow(id: ConnectionId) {
    return this.staged.has(id) ? this.staged.get(id) : this.seen.get(id);
  }

  private run<T>(fn: (tx: DrizzleTx) => T): [T, Set<string>] {
    const outer = { touched: this.touched, staged: this.staged };
    this.touched = new Set();
    this.staged = new Map();
    try {
      const result = this.repository.transaction(fn);
      for (const [id, seen] of this.staged) {
        if (seen) this.seen.set(id, seen);
        else this.seen.delete(id);
      }
      return [result, this.touched];
    } finally {
      this.touched = outer.touched;
      this.staged = outer.staged;
    }
  }

  private async follow(kinds: Set<string>): Promise<void> {
    const custodies = new Set([...kinds].flatMap((kind) => this.custodyOf(kind) ?? []));
    await Promise.all(
      [...custodies].map((custody) => {
        const step = (this.chains.get(custody) ?? Promise.resolve()).then(() =>
          this.bringInStep(custody),
        );
        this.chains.set(custody, step);
        return step;
      }),
    );
  }

  /** Writes the custody's copies from what is kept, or clears them. Copies that
   *  fail to be written are cleared, so they are never left showing an older
   *  grant. */
  private async bringInStep(custody: GrantCustody): Promise<void> {
    try {
      const accounts = (await this.repository.all()).flatMap((connection) =>
        this.custodyOf(connection.connectionKind) === custody && isHeld(connection)
          ? {
              material:
                connection.grant.state === "authorized"
                  ? connection.grant.credential?.material.record
                  : undefined,
              profile: connection.grant.profile ?? {},
            }
          : [],
      );
      if (accounts.some(({ material }) => material)) {
        this.cleared.delete(custody);
        await custody.sync(accounts);
      } else if (!this.cleared.has(custody)) {
        await custody.clear();
        this.cleared.add(custody);
      }
    } catch (err) {
      this.log.warn("could not bring a credential's copies in step; clearing them", {
        error: err instanceof Error ? err.message : String(err),
      });
      await custody.clear().catch(() => {});
    }
  }
}

/** Whether `connection` holds a grant. A broken one has no copy, and still
 *  decides which account comes first. */
function isHeld(connection: StoredConnection): boolean {
  return connection.grant.state !== "unauthorized";
}

/** True when the copies read nothing that differs between `a` and `b`. */
function sameCopies(a: StoredConnection, b: StoredConnection): boolean {
  return (
    a.grant.state === b.grant.state &&
    JSON.stringify(a.grant.credential) === JSON.stringify(b.grant.credential) &&
    JSON.stringify(a.grant.profile) === JSON.stringify(b.grant.profile)
  );
}
