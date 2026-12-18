import type { EventDeliveriesRepository } from "../db/repositories/event-deliveries.js";
import { createLogger } from "../logger.js";
import type { Event, EventData } from "./events.js";

const log = createLogger("event-deliveries");
const HOUR = 3_600_000;
const MAX_RUNNING = 10;
const MAX_PARKED_PER_GROUP = 256;
const DRAIN_MS = 30_000;

/** Never throws: a thrown value may have no usable string form. */
export function messageOf(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : String(error);
  } catch {
    return "(error with no message)";
  }
}

export type DeliveryAnswer = "taken" | "rejected" | "not_yet";
export type Handler = (event: Event) => Promise<DeliveryAnswer> | DeliveryAnswer;

export function retryDelayMs(attempts: number, random = Math.random): number {
  const base = Math.min(30_000 * 2 ** (attempts - 1), HOUR);
  return Math.min(HOUR, Math.round(base * (0.8 + 0.4 * random())));
}

export class Subscription {
  private attached?: { handle: Handler; group?: (event: Event) => string };
  private readonly active = new Set<string>();
  // Everything due through this cursor is running, finished or parked by group.
  // SQLite remains authoritative across a retry reset, reattach or restart.
  private cursor?: { at: Date; seq: number };
  private readonly overflow = new Map<string, number>();
  private nextBucket = 0;
  private readonly parked = new Map<string, Map<number, number>>();
  private readonly running = new Map<number, Promise<void>>();
  private readonly warned = new Set<number>();
  private timer?: ReturnType<typeof setTimeout>;
  private queued = false;
  private stopDeadline = Infinity;

  private get stopped() {
    return this.stopDeadline !== Infinity;
  }
  private retries = 0;

  constructor(
    readonly name: string,
    readonly topic: string,
    private readonly repo: EventDeliveriesRepository,
    private readonly now: () => number,
    private readonly outside: (run: () => void) => void,
  ) {}

  attach(handle: Handler, group?: (event: Event) => string) {
    if (this.attached || this.stopped) throw new Error(`Cannot attach to ${this.name}`);
    const token = { handle, group };
    this.rewind();
    this.attached = token;
    this.wake();
    return () => {
      if (this.attached === token) this.attached = undefined;
    };
  }

  private rewind() {
    this.cursor = undefined;
    this.parked.clear();
    this.overflow.clear();
    this.nextBucket = 0;
  }

  retryNow() {
    if (this.stopped) return;
    this.repo.dueNow(this.name, new Date(this.now()));
    this.rewind();
    this.retries++;
    this.wake();
  }

  /** Read committed rows on the next turn, outside the publisher's transaction. */
  wake(publishedAt?: Date) {
    // The wall clock can move backwards between publishes.
    if (publishedAt && this.cursor && publishedAt < this.cursor.at) this.rewind();
    if (!this.attached || this.stopped || this.queued) return;
    this.queued = true;
    this.outside(() =>
      setImmediate(() => {
        this.queued = false;
        this.pump();
      }),
    );
  }

  private later(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.wake(), Math.min(ms, HOUR));
    this.timer.unref?.();
  }

  private ready(limit: number) {
    const ready: { seq: number; attempts: number; at: null; group: string }[] = [];
    for (const [group, queue] of this.parked) {
      if (this.active.has(group)) continue;
      const bucket = this.overflow.get(group);
      if (!queue.size && bucket !== undefined) {
        const rows = this.repo.refill(this.name, bucket, MAX_PARKED_PER_GROUP);
        for (const row of rows) queue.set(row.seq, row.attempts);
        if (rows.length < MAX_PARKED_PER_GROUP) this.overflow.delete(group);
        if (!queue.size) {
          this.parked.delete(group);
          continue;
        }
      }
      const first = queue.entries().next().value;
      if (!first) continue;
      ready.push({ group, seq: first[0], attempts: first[1], at: null });
      if (ready.length === limit) break;
    }
    return ready;
  }

  private pump() {
    clearTimeout(this.timer);
    const token = this.attached;
    if (!token || this.stopped || this.running.size >= MAX_RUNNING) return;
    try {
      const slots = MAX_RUNNING - this.running.size;
      const ready = this.ready(slots);
      const limit = token.group ? 32 : slots;
      const pending =
        ready.length === slots
          ? []
          : this.repo.pending(this.name, [...this.running.keys()], limit, this.cursor);
      for (const item of [...ready, ...pending]) {
        if (this.attached !== token || this.stopped) return;
        const { seq, attempts, at } = item;
        if (at && at.getTime() > this.now()) return this.later(at.getTime() - this.now());
        const row = this.repo.event(seq);
        if (!row) throw new Error(`Missing event ${seq}`);
        const event: Event = {
          topic: row.topic,
          id: row.eventId,
          publisher: row.publisher,
          publishedAt: row.publishedAt,
          data: row.data as EventData,
        };
        let handle = token.handle;
        let group: string | undefined;
        try {
          group = item.at === null ? item.group : token.group?.(event);
        } catch (error) {
          // Grouping is subscriber code. Persist its failure like a handler failure.
          handle = () => {
            throw error;
          };
        }
        if (token.group && item.at !== null) this.cursor = { seq, at: item.at };
        if (group !== undefined) {
          if (this.active.has(group)) {
            const queue = this.parked.get(group) ?? new Map<number, number>();
            // Keep scanning for other groups. Excess rows stay solely in SQLite
            // until this group's buffered work has run.
            if (queue.size >= MAX_PARKED_PER_GROUP || this.overflow.has(group)) {
              if (!this.nextBucket) this.repo.beginOverflow(this.name);
              const bucket = this.overflow.get(group) ?? ++this.nextBucket;
              this.overflow.set(group, bucket);
              this.repo.spill(this.name, bucket, seq, attempts);
            } else {
              queue.set(seq, attempts);
              this.parked.set(group, queue);
            }
            continue;
          }
          const queue = this.parked.get(group);
          if (queue?.delete(seq) && queue.size === 0 && !this.overflow.has(group))
            this.parked.delete(group);
          this.active.add(group);
        }
        const work = Promise.resolve()
          .then(async () => {
            if (this.attached === token && !this.stopped)
              await this.deliver(token, handle, event, seq, attempts);
          })
          .finally(() => {
            // A replacement scan excluded this running sequence before the old answer was discarded.
            if (this.attached !== token) this.rewind();
            if (group !== undefined) this.active.delete(group);
            this.running.delete(seq);
          })
          .then(
            () => {
              this.wake();
            },
            (error) => {
              this.failed(error);
            },
          );
        this.running.set(seq, work);
        if (this.running.size >= MAX_RUNNING) return;
      }
      if (token.group && pending.length === limit) this.wake();
    } catch (error) {
      this.failed(error);
    }
  }

  private failed(error: unknown) {
    this.rewind();
    log.error("could not update subscription", {
      subscription: this.name,
      error: messageOf(error),
    });
    if (!this.stopped) this.later(30_000);
  }

  private async deliver(
    token: { handle: Handler },
    handle: Handler,
    event: Event,
    seq: number,
    attempts: number,
  ) {
    const generation = this.retries;
    const fields = { subscription: this.name, topic: this.topic, seq };
    if (this.now() - event.publishedAt.getTime() >= 24 * HOUR && !this.warned.has(seq)) {
      this.warned.add(seq);
      log.warn("event owed for over a day", fields);
    }
    const slow = setTimeout(
      () => log.warn("handler still running after 15 minutes", fields),
      15 * 60_000,
    );
    slow.unref?.();
    let answer: DeliveryAnswer = "not_yet";
    let error: string | null = null;
    try {
      answer = await handle(event);
    } catch (cause) {
      error = messageOf(cause);
      log.warn("event handler failed", { ...fields, error });
    } finally {
      clearTimeout(slow);
    }
    if (answer === "rejected") log.warn("event rejected", fields);
    const retryAt =
      answer !== "taken" && answer !== "rejected"
        ? new Date(this.now() + retryDelayMs(attempts + 1))
        : null;
    // Keep the slot while SQLite is busy. Calling the
    // handler again could repeat an external effect it already completed.
    let wait = 100;
    while (this.attached === token && performance.now() < this.stopDeadline) {
      try {
        if (retryAt) {
          const at = generation === this.retries ? retryAt : new Date(this.now());
          this.repo.retry(this.name, seq, attempts + 1, at, error, this.stopDeadline);
          if (this.cursor && at <= this.cursor.at) this.rewind();
        } else {
          this.repo.finish(this.name, seq, this.stopDeadline);
          this.warned.delete(seq);
        }
        return;
      } catch (cause) {
        log.warn("could not save event answer, will retry", { ...fields, error: messageOf(cause) });
        const remaining = this.stopDeadline - performance.now();
        if (remaining <= 0) return;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(wait, remaining));
          timer.unref?.();
        });
        wait = Math.min(wait * 2, 2000);
      }
    }
  }

  async stop() {
    this.stopDeadline = Math.min(this.stopDeadline, performance.now() + DRAIN_MS);
    clearTimeout(this.timer);
    if (this.running.size) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(this.running.values()),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, Math.max(0, this.stopDeadline - performance.now()));
        }),
      ]);
      clearTimeout(timeout);
    }
    this.attached = undefined;
  }
}
