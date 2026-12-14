// Rome's side of the relay mailbox (docs/design/mailbox.md): it keeps each
// fetched request before the fetch loop acknowledges it, picks the owner from
// the request's URL, and hands each path's oldest request to the owner's
// receiver. A path waits only on itself, so one owner's trouble never delays
// another's requests.

import type {
  MailboxRequestsRepository,
  StoredMailboxRequest,
} from "../db/repositories/mailbox-requests.js";
import { createLogger } from "../logger.js";
import { RELAY_INTERNAL_HEADER_PREFIX } from "./protocol.js";
import {
  type Answer,
  type DropReason,
  type Owner,
  type Receiver,
  ownerKey,
  ownerOfKey,
} from "./receiver.js";

const log = createLogger("mailbox-delivery");

export const MAX_FAILURES = 5;
export const MAX_WAIT_MS = 24 * 60 * 60_000;
export const MAX_WAITING_PER_PATH = 1_000;
export const MAX_WAITING = 10_000;
export const ATTEMPT_TIMEOUT_MS = 30_000;
const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 30_000;
const TICK_MS = 1_000;
const NAME = /^[a-z0-9][a-z0-9_-]*$/;

/** A request as the relay sends it. */
export interface FetchedRequest {
  readonly seq: number;
  readonly receivedAt: number;
  /** The path and query as posted, such as `/h/<mailbox>/line/c1?x=1`. */
  readonly path: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array | null;
}

export interface MailboxDeliveryDeps {
  store: MailboxRequestsRepository;
  /** The receiver of an owner now, or null when no part of Rome owns it. */
  receiverOf(owner: Owner): Receiver | null;
  /** Who a request posted to the mailbox's URL with no name is for, by the
   *  headers outside services send today. Goes once none posts there. */
  ownerOfUnnamed(headers: Headers): Owner | null;
  now?: () => number;
}

export interface OwnerStatus {
  owner: Owner;
  waiting: number;
  /** The request that left last without being taken, and why. */
  lastDrop: { requestId: string; reason: DropReason; at: number } | null;
  /** The latest failure of a receiver, which may still be retried. */
  lastFailure: { requestId: string; error: string; at: number } | null;
}

export class MailboxDelivery {
  private readonly deps: MailboxDeliveryDeps;
  private readonly now: () => number;
  /** Order keys with an attempt that has not settled. */
  private readonly held = new Map<string, Promise<void>>();
  private readonly drops = new Map<string, OwnerStatus["lastDrop"]>();
  private readonly failures = new Map<string, OwnerStatus["lastFailure"]>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private passQueued = false;

  constructor(deps: MailboxDeliveryDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  /** The highest seq of `mailboxId` kept or skipped. The fetch loop
   *  acknowledges up to it. */
  cursor(mailboxId: string): number {
    return this.deps.store.cursor(mailboxId);
  }

  /**
   * Keeps a fetched request. A request at or below the cursor was kept before
   * and its acknowledgement lost, so it is skipped. A request whose URL names
   * no owner is dropped and never holds the mailbox. `full`: Rome holds all
   * it may, so the fetch loop stops acknowledging and the relay keeps the rest.
   */
  keep(mailboxId: string, fetched: FetchedRequest): "kept" | "full" {
    const store = this.deps.store;
    if (fetched.seq <= store.cursor(mailboxId)) return "kept";
    const id = `${mailboxId}:${fetched.seq}`;
    // Split by hand: URL parsing would resolve `..` and hide it from route().
    const queryAt = fetched.path.indexOf("?");
    const pathname = queryAt < 0 ? fetched.path : fetched.path.slice(0, queryAt);
    const query = queryAt < 0 ? "" : fetched.path.slice(queryAt);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(fetched.headers)) {
      if (!name.toLowerCase().startsWith(RELAY_INTERNAL_HEADER_PREFIX)) headers[name] = value;
    }
    // `/h/<mailbox>/<name>/…`: what follows the mailbox names the owner.
    const routed = this.route(pathname.split("/").slice(3), new Headers(headers));
    if (!routed) {
      store.skip(mailboxId, fetched.seq);
      log.warn("mailbox request dropped: its URL names no owner", {
        requestId: id,
        path: pathname,
      });
      return "kept";
    }
    if (store.count() >= MAX_WAITING) return "full";
    const key = ownerKey(routed.owner);
    const orderKey = JSON.stringify([key, ...routed.path]);
    if (store.countOn(orderKey) >= MAX_WAITING_PER_PATH) {
      store.skip(mailboxId, fetched.seq);
      this.recordDrop(key, id, "overflow");
      return "kept";
    }
    const now = new Date(this.now());
    store.keep(
      {
        id,
        owner: key,
        path: routed.path,
        orderKey,
        method: fetched.method,
        query,
        headers,
        body: Buffer.from(fetched.body ?? new Uint8Array(0)),
        receivedAt: new Date(fetched.receivedAt),
        fetchedAt: now,
        nextAttemptAt: now,
      },
      mailboxId,
      fetched.seq,
    );
    this.soon();
    return "kept";
  }

  /** Starts every path that has a due request and no attempt in flight, and
   *  settles when every attempt in flight has. */
  async deliverDue(): Promise<void> {
    for (const key of this.deps.store.orderKeys()) {
      if (this.held.has(key)) continue;
      this.held.set(
        key,
        this.runPath(key)
          .catch((error) =>
            log.error("mailbox path stopped", { orderKey: key, error: String(error) }),
          )
          .finally(() => this.held.delete(key)),
      );
    }
    await Promise.all(this.held.values());
  }

  /** Delivers once the caller's synchronous work is done, so a batch of
   *  keeps starts one pass. */
  private soon(): void {
    if (this.passQueued) return;
    this.passQueued = true;
    queueMicrotask(() => {
      this.passQueued = false;
      void this.deliverDue();
    });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.deliverDue(), TICK_MS);
    void this.deliverDue();
  }

  /** Stops starting attempts and waits for those in flight. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await Promise.allSettled([...this.held.values()]);
  }

  status(): OwnerStatus[] {
    const byOwner = new Map<string, OwnerStatus>();
    const entry = (key: string) => {
      let status = byOwner.get(key);
      if (!status) {
        status = { owner: ownerOfKey(key), waiting: 0, lastDrop: null, lastFailure: null };
        byOwner.set(key, status);
      }
      return status;
    };
    for (const { owner, waiting } of this.deps.store.waitingByOwner())
      entry(owner).waiting = waiting;
    for (const [key, drop] of this.drops) entry(key).lastDrop = drop;
    for (const [key, failure] of this.failures) entry(key).lastFailure = failure;
    return [...byOwner.values()];
  }

  /** The owner and the path below its endpoint, or null when the URL names
   *  none. Each segment is decoded once and must be a plain name. */
  private route(raw: string[], headers: Headers): { owner: Owner; path: string[] } | null {
    let below: string[];
    try {
      below = raw.map(decodeURIComponent);
    } catch {
      return null;
    }
    if (below.at(-1) === "") below = below.slice(0, -1);
    if (below.some((s) => s === "" || s === "." || s === ".." || s.includes("/"))) return null;
    if (below.length === 0) {
      const owner = this.deps.ownerOfUnnamed(headers);
      return owner ? { owner, path: [] } : null;
    }
    const [first, second] = below;
    if (first === "apps") {
      return second && NAME.test(second) ? { owner: { app: second }, path: below.slice(2) } : null;
    }
    return first && NAME.test(first) ? { owner: { kind: first }, path: below.slice(1) } : null;
  }

  private async runPath(orderKey: string): Promise<void> {
    for (;;) {
      const head = this.deps.store.head(orderKey);
      if (!head || head.nextAttemptAt.getTime() > this.now()) return;
      await this.attempt(head);
    }
  }

  private async attempt(row: StoredMailboxRequest): Promise<void> {
    const store = this.deps.store;
    if (this.now() - row.fetchedAt.getTime() >= MAX_WAIT_MS) return this.drop(row, "expired");
    const receiver = this.deps.receiverOf(ownerOfKey(row.owner));
    if (!receiver) return this.drop(row, "no_receiver");
    let answer: Answer | "failed";
    try {
      answer = await answerOf(receiver, row);
    } catch (error) {
      answer = "failed";
      const message = error instanceof Error ? error.message : String(error);
      this.failures.set(row.owner, { requestId: row.id, error: message, at: this.now() });
      log.warn("mailbox receiver failed", { requestId: row.id, owner: row.owner, error: message });
    }
    if (answer === "taken") return store.remove(row.id);
    if (answer === "rejected") return this.drop(row, "rejected");
    const failures = row.failures + (answer === "failed" ? 1 : 0);
    if (failures >= MAX_FAILURES) return this.drop(row, "failed");
    const waits = row.waits + 1;
    const delay = Math.min(LAST_RETRY_MS, FIRST_RETRY_MS * 2 ** (waits - 1));
    store.update(row.id, { failures, waits, nextAttemptAt: new Date(this.now() + delay) });
  }

  private drop(row: StoredMailboxRequest, reason: DropReason): void {
    this.deps.store.remove(row.id);
    this.recordDrop(row.owner, row.id, reason);
  }

  private recordDrop(owner: string, requestId: string, reason: DropReason): void {
    this.drops.set(owner, { requestId, reason, at: this.now() });
    const level = reason === "rejected" ? "info" : "warn";
    log[level]("mailbox request dropped", { requestId, owner, reason });
  }
}

/** The receiver's answer. Its signal aborts after ATTEMPT_TIMEOUT_MS, and the
 *  answer is awaited anyway, so its path stays held until it settles. */
async function answerOf(receiver: Receiver, row: StoredMailboxRequest): Promise<Answer> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`no answer within ${ATTEMPT_TIMEOUT_MS} ms`));
    log.warn("mailbox receiver passed its time and still holds its path", { requestId: row.id });
  }, ATTEMPT_TIMEOUT_MS);
  try {
    return await receiver.receive(
      {
        id: row.id,
        path: row.path,
        method: row.method,
        query: new URLSearchParams(row.query),
        headers: new Headers(row.headers),
        body: new Uint8Array(row.body),
        receivedAt: row.receivedAt,
      },
      controller.signal,
    );
  } finally {
    clearTimeout(timer);
  }
}
