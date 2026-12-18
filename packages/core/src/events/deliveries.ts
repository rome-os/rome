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

export class Subscription {
  private attached?: { handle: Handler; group?: (event: Event) => string };
  private readonly active = new Set<string>();
  private scanning = false;
  private rescan = false;
  // Membership is stable for one attachment. Never retain the skipped payloads.
  private readonly skipped = new Map<number, string>();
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
    this.skipped.clear();
    this.attached = token;
    this.wake();
    return () => {
      if (this.attached === token) this.attached = undefined;
    };
  }

  retryNow() {
    this.repo.dueNow(this.name, new Date(this.now()));
    this.retries++;
    this.wake();
  }

  /** Read committed rows on the next turn, outside the publisher's transaction. */
  wake() {
    if (!this.attached || this.stopped || this.queued) return;
    if (this.scanning) {
      this.rescan = true;
      return;
    }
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

  private pump(after?: { at: Date; seq: number }, through?: number) {
    this.scanning = false;
    clearTimeout(this.timer);
    const token = this.attached;
    if (!token || this.stopped || this.running.size >= MAX_RUNNING) return;
    try {
      // Busy groups consume no slots. Bound the number of payloads read in one turn.
      const limit = token.group ? 32 : MAX_RUNNING - this.running.size;
      const pending = this.repo.pending(this.name, [...this.running.keys()], limit, after);
      for (const { seq, at, attempts } of pending) {
        if (this.attached !== token || this.stopped) return;
        // A stream faster than the scanner must still let a freed group run again.
        if (through !== undefined && seq > through) {
          this.rescan = true;
          return;
        }
        const wait = at.getTime() - this.now();
        if (wait > 0) return this.later(wait);
        const known = this.skipped.get(seq);
        if (known !== undefined && this.active.has(known)) continue;
        const row = this.repo.event(seq);
        if (!row) throw new Error(`Missing event ${seq}`);
        const event: Event = {
          topic: row.topic,
          id: row.eventId,
          publisher: row.publisher,
          publishedAt: row.publishedAt,
          data: row.data as EventData,
        };
        const group = token.group?.(event);
        if (group !== undefined) {
          if (this.active.has(group)) {
            this.skipped.set(seq, group);
            continue;
          }
          this.skipped.delete(seq);
          this.active.add(group);
        }
        const work = Promise.resolve()
          .then(async () => {
            if (this.attached === token && !this.stopped)
              await this.deliver(token, event, seq, attempts);
          })
          .finally(() => {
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
      if (token.group && pending.length === limit) {
        const last = pending[pending.length - 1];
        const end = through ?? this.repo.latestSeq();
        this.scanning = true;
        setImmediate(() => this.pump(last, end));
      }
    } catch (error) {
      this.failed(error);
    } finally {
      if (!this.scanning && this.rescan) {
        this.rescan = false;
        this.wake();
      }
    }
  }

  private failed(error: unknown) {
    log.error("could not update subscription", {
      subscription: this.name,
      error: messageOf(error),
    });
    if (!this.stopped) this.later(30_000);
  }

  private async deliver(token: { handle: Handler }, event: Event, seq: number, attempts: number) {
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
    let wait = 100;
    while (this.attached === token && performance.now() < this.stopDeadline) {
      try {
        if (retryAt) {
          const at = generation === this.retries ? retryAt : new Date(this.now());
          this.repo.retry(this.name, seq, attempts + 1, at, error, this.stopDeadline);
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
