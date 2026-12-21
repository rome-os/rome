// The store under the connection state machine. Vocabulary:
// docs/design/connections.md.

import { KIND_EXCLUDES } from "@rome/api-types/connection-kind-entries";
import type { DrizzleTx, SqliteExec } from "../db/index.js";
import type { Logger } from "../logger.js";
import type { GrantAccount } from "./grant.js";
import type { ConnectionsRepository, StoredConnection } from "./repository.js";
import type { ConnectionId, GrantCustody } from "./types.js";

/**
 * Connections as the registry keeps them: the repository, plus the copies of a
 * credential that a consumer outside Rome's process reads (a kind's
 * `custody`: GitHub's token file and shell auth, Shopify's token file). The
 * registry only decides what to save; each committed save brings the copies
 * in step with it, so they never run ahead of the database.
 *
 * A kind's copies follow what is saved for every kind that shares them (the
 * kind and the kinds it excludes): written from the one connection among them
 * whose grant is authorized with a credential kept inline, cleared when there
 * is none. A credential held outside the store leaves them as they are. A
 * failed copy is logged and never fails the save; the next save of the kind,
 * or the next boot, brings it in step again.
 */
export class ConnectionStore implements ConnectionsRepository {
  /** Kinds a transaction now running saved or removed, written into once it
   *  commits. Transactions are synchronous, so it holds one at a time. */
  private touched = new Set<string>();
  /** Each connection seen: its kind, and whether it holds a grant. Only a
   *  save or removal that gives or ends a held grant moves the copies. */
  private readonly seen = new Map<ConnectionId, { kind: string; held: boolean }>();
  /** One chain per set of shared copies, so two writes never interleave. */
  private readonly chains = new Map<string, Promise<void>>();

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
    const wasHeld = this.seen.get(connection.id)?.held ?? false;
    if (this.see(connection) || wasHeld) this.touched.add(connection.connectionKind);
  }

  remove(exec: SqliteExec, id: ConnectionId): void {
    this.repository.remove(exec, id);
    const was = this.seen.get(id);
    if (was?.held) this.touched.add(was.kind);
  }

  async update(
    id: ConnectionId,
    next: (current: StoredConnection) => StoredConnection,
    inTx?: (tx: DrizzleTx) => void,
  ): Promise<void> {
    let kind: string | undefined;
    await this.repository.update(
      id,
      (current) => {
        const saved = next(current);
        kind = saved.connectionKind;
        this.see(saved);
        return saved;
      },
      inTx,
    );
    if (kind !== undefined) await this.follow(new Set([kind]));
  }

  /** Writes every kind's copies from what is kept, as boot does once the
   *  process's own files are gone. */
  restore(): Promise<void> {
    return this.follow(new Set([...this.seen.values()].map((c) => c.kind)));
  }

  /** Settles once every copy asked for so far is written or cleared. */
  async settled(): Promise<void> {
    await Promise.all(this.chains.values());
  }

  /** Records `connection` as seen; answers whether it holds a grant. */
  private see(connection: StoredConnection): boolean {
    const held = connection.grant.state !== "unauthorized";
    this.seen.set(connection.id, { kind: connection.connectionKind, held });
    return held;
  }

  private run<T>(fn: (tx: DrizzleTx) => T): [T, Set<string>] {
    const outer = this.touched;
    this.touched = new Set();
    try {
      const result = this.repository.transaction(fn);
      return [result, this.touched];
    } finally {
      this.touched = outer;
    }
  }

  private follow(kinds: Set<string>): Promise<void> {
    const sharers = new Map<string, readonly string[]>();
    for (const kind of kinds) {
      const sharing = [kind, ...(KIND_EXCLUDES[kind] ?? [])].sort();
      if (sharing.some((k) => this.custodyOf(k))) sharers.set(sharing.join("+"), sharing);
    }
    return Promise.all(
      [...sharers].map(([key, sharing]) => {
        const step = (this.chains.get(key) ?? Promise.resolve()).then(() =>
          this.bringInStep(sharing),
        );
        this.chains.set(key, step);
        return step;
      }),
    ).then(() => {});
  }

  private async bringInStep(sharing: readonly string[]): Promise<void> {
    try {
      const kept = (await this.repository.all()).filter((c) => sharing.includes(c.connectionKind));
      const holder = kept.find((c) => c.grant.state === "authorized" && c.grant.credential);
      if (holder) {
        const material = holder.grant.credential?.material;
        if (material?.kind !== "inline") return;
        await this.custodyOf(holder.connectionKind)?.sync(
          material.record,
          holder.grant.profile ?? {},
        );
        return;
      }
      for (const kind of sharing) await this.custodyOf(kind)?.clear();
    } catch (err) {
      this.log.warn("could not bring a credential's copies in step", {
        connectionKinds: sharing.join(", "),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
