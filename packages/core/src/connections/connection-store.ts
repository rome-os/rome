// The store under the connection state machine. Vocabulary:
// docs/design/connections.md.

import type { DrizzleTx, SqliteExec } from "../db/index.js";
import type { Logger } from "../logger.js";
import type { GrantAccount } from "./grant.js";
import type { ConnectionsRepository, StoredConnection } from "./repository.js";
import type { ConnectionId, SecretRecord } from "./types.js";

/** One who hears that a connection of `kinds` was given, lost or changed a credential. */
interface CredentialListener {
  readonly kinds: ReadonlySet<string>;
  readonly heard: () => Promise<void>;
  /** Settles once it has dealt with all it was told. */
  last: Promise<void>;
}

/**
 * Connections as the registry keeps them: the repository, plus who is told of a changed
 * credential, such as the keeper of a copy that a tool outside Rome's process reads. They
 * are told after each committed save, so none runs ahead of the database. One that fails
 * is logged and never fails the save.
 */
export class ConnectionStore implements ConnectionsRepository {
  /** What a transaction now running saved or removed: the kinds whose credentials
   *  changed once it commits, and what it saw of each connection, kept only if
   *  it commits. Transactions are synchronous, so it holds one at a time. */
  private touched = new Set<string>();
  private staged = new Map<ConnectionId, { kind: string; held: boolean } | null>();
  /** Each connection seen: its kind, and whether it holds a grant, working or
   *  broken. Only a save or removal that gives, changes or ends one is
   *  told. */
  private readonly seen = new Map<ConnectionId, { kind: string; held: boolean }>();
  private readonly listeners: CredentialListener[] = [];

  constructor(
    private readonly repository: ConnectionsRepository,
    private readonly log: Logger,
  ) {}

  /** Tells `heard`, once at a time, of each credential of `kinds` given, changed or ended.
   *  Whoever changed it waits for `heard`. */
  onCredentialsChanged(kinds: ReadonlySet<string>, heard: () => Promise<void>): void {
    this.listeners.push({ kinds, heard, last: Promise.resolve() });
  }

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

  /** Runs `fn` in one transaction and tells of the credentials it changed
   *  without waiting for who hears it; {@link commit} waits. */
  transaction<T>(fn: (tx: DrizzleTx) => T): T {
    const [result, kinds] = this.run(fn);
    void this.tell(kinds);
    return result;
  }

  /** Runs `fn` in one transaction, then tells of the credentials it changed. */
  async commit<T>(fn: (tx: DrizzleTx) => T): Promise<T> {
    const [result, kinds] = this.run(fn);
    await this.tell(kinds);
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
    let same = false;
    await this.repository.update(
      id,
      (current) => {
        saved = next(current);
        same = sameCredential(current, saved);
        return saved;
      },
      inTx,
    );
    if (!saved) return;
    this.see(saved);
    // Not waited for, as after a transaction; settled() waits.
    if (!same) void this.tell(new Set([saved.connectionKind]));
  }

  /** Tells of every kind in `kinds`, as boot does: a restart wiped what was made of their
   *  credentials, or a stop came between a save and its telling. */
  restore(kinds: Iterable<string>): Promise<void> {
    return this.tell(new Set(kinds));
  }

  /** Settles once all that was told so far has been dealt with. */
  async settled(): Promise<void> {
    await Promise.all(this.listeners.map(({ last }) => last));
  }

  /** Settles once all that was told of `connectionKind` so far has been dealt with. */
  async settledFor(connectionKind: string): Promise<void> {
    await Promise.all(this.hearing(new Set([connectionKind])).map(({ last }) => last));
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

  private hearing(kinds: ReadonlySet<string>): CredentialListener[] {
    return this.listeners.filter((listener) => [...kinds].some((kind) => listener.kinds.has(kind)));
  }

  private async tell(kinds: ReadonlySet<string>): Promise<void> {
    await Promise.all(
      this.hearing(kinds).map((listener) => {
        listener.last = listener.last.then(listener.heard).catch((err: unknown) =>
          this.log.warn("a changed credential was not dealt with", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        return listener.last;
      }),
    );
  }
}

/** Whether `connection` holds a grant, working or broken. */
function isHeld(connection: StoredConnection): boolean {
  return connection.grant.state !== "unauthorized";
}

/** True when `a` and `b` hold the same credential of the same account, and work alike. */
function sameCredential(a: StoredConnection, b: StoredConnection): boolean {
  return (
    a.grant.state === b.grant.state &&
    JSON.stringify(a.grant.credential) === JSON.stringify(b.grant.credential) &&
    JSON.stringify(a.grant.profile) === JSON.stringify(b.grant.profile)
  );
}
