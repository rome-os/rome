import type { EventDeliveriesRepository } from "../db/repositories/event-deliveries.js";
import { createLogger } from "../logger.js";
import type { Event, EventData } from "./events.js";

const log = createLogger("event-deliveries");
const HOUR = 3_600_000;
const MAX_RUNNING = 10;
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

type Attachment = {
  handle: Handler;
  limit: number;
  batch?: { seqs: number[]; saved: Promise<void> };
};

export class Subscription {
  private attached?: Attachment;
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

  attach(handle: Handler, { serial = false } = {}) {
    if (this.attached || this.stopped) throw new Error(`Cannot attach to ${this.name}`);
    const token = { handle, limit: serial ? 1 : MAX_RUNNING };
    this.attached = token;
    this.wake();
    return () => {
      if (this.attached === token) this.attached = undefined;
    };
  }

  retryNow() {
    if (this.stopped) return;
    this.repo.dueNow(this.name, new Date(this.now()));
    this.retries++;
    this.wake();
  }

  /** Read committed rows on the next turn, outside the publisher's transaction. */
  wake() {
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

  // SQLite owns the backlog. Read only what can start in this turn.
  private pump() {
    clearTimeout(this.timer);
    const token = this.attached;
    if (!token || this.stopped || this.running.size >= token.limit) return;
    try {
      const slots = token.limit - this.running.size;
      const pending = this.repo.pending(this.name, [...this.running.keys()], slots);
      for (const { seq, at, attempts } of pending) {
        const delay = at.getTime() - this.now();
        if (delay > 0) return this.later(delay);
        const work = Promise.resolve()
          .then(() => {
            if (this.attached === token && !this.stopped) return this.deliver(token, seq, attempts);
          })
          .finally(() => this.running.delete(seq))
          .then(
            () => this.wake(),
            (error) => this.failed(error),
          );
        this.running.set(seq, work);
      }
    } catch (error) {
      this.failed(error);
    }
  }

  private failed(error: unknown) {
    log.error("could not update subscription", {
      subscription: this.name,
      error: messageOf(error),
    });
    if (!this.stopped) this.later(30_000);
  }

  private finish(seqs: number[]) {
    this.repo.finish(this.name, seqs, this.stopDeadline);
    for (const seq of seqs) this.warned.delete(seq);
  }

  // Share a commit only among answers ready before the next microtask.
  // Each delivery keeps its slot until that commit succeeds.
  private finishTogether(token: Attachment, seq: number) {
    if (!token.batch) {
      const seqs: number[] = [];
      const saved = Promise.resolve().then(() => {
        token.batch = undefined;
        if (this.attached === token) this.finish(seqs);
      });
      token.batch = { seqs, saved };
    }
    token.batch.seqs.push(seq);
    return token.batch.saved;
  }

  private async deliver(token: Attachment, seq: number, attempts: number) {
    const generation = this.retries;
    const fields = { subscription: this.name, topic: this.topic, seq };
    const slow = setTimeout(
      () => log.warn("handler still running after 15 minutes", fields),
      15 * 60_000,
    );
    slow.unref?.();
    let answer: DeliveryAnswer = "not_yet";
    let error: string | null = null;
    try {
      const row = this.repo.event(seq);
      if (!row) throw new Error(`Missing event ${seq}`);
      const event: Event = {
        topic: row.topic,
        id: row.eventId,
        publisher: row.publisher,
        publishedAt: row.publishedAt,
        data: row.data as EventData,
      };
      if (this.now() - event.publishedAt.getTime() >= 24 * HOUR && !this.warned.has(seq)) {
        this.warned.add(seq);
        log.warn("event owed for over a day", fields);
      }
      answer = await token.handle(event);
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
    let batch = this.running.size > 1;
    let wait = 100;
    while (this.attached === token && performance.now() < this.stopDeadline) {
      try {
        if (retryAt) {
          const at = generation === this.retries ? retryAt : new Date(this.now());
          this.repo.retry(this.name, seq, attempts + 1, at, error, this.stopDeadline);
        } else if (batch) {
          await this.finishTogether(token, seq);
        } else {
          this.finish([seq]);
        }
        return;
      } catch (cause) {
        // A single bad row must not block the other answers on retry.
        batch = false;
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
