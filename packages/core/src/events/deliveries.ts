import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type {
  EventDeliveriesRepository,
  EventDeliveryInput,
  EventDeliveryRow,
} from "../db/repositories/event-deliveries.js";
import { createLogger } from "../logger.js";

const log = createLogger("event-deliveries");

/** An event as core mail stores and reads it, before mail subscribes to Events. */
export interface BusEvent {
  /** Event type, e.g. "connector.gmail.message_received". */
  name: string;
  /** Who emitted it: an app's id, or the name of a part of Rome. */
  source: string;
  payload: Record<string, unknown>;
  /** ISO 8601 timestamp stamped at publish time. */
  emittedAt: string;
}

/**
 * A consumer's answer to one event, as Rome Cloud's relay reads a receiver's
 * (relay/README.md). `taken` and `rejected` end the delivery. `not_yet` asks
 * again later without counting a failure, for every event of its key, such as
 * a mailbox whose connection is broken. A throw is a failure, tried again
 * after a longer wait each time.
 */
export type DeliveryAnswer = "taken" | "rejected" | "not_yet";

/** A consumer in core that must answer every event it takes. */
export interface DeliveryConsumer {
  /** Stored with each row it owes, such as `core:mail`. */
  name: string;
  /** Whether it takes the event. Read synchronously while the event is published. */
  takes(event: BusEvent): boolean;
  /** Events with one key are delivered one at a time, oldest first, such as one mailbox's mail. */
  keyOf(event: BusEvent): string;
  /** The event's own id, so one event published twice is owed once while it waits. */
  idOf(event: BusEvent): string;
  handle(event: BusEvent): Promise<DeliveryAnswer>;
}

/** A payload larger than this is not kept for a consumer: it is logged and dropped for it. */
export const MAX_DELIVERY_PAYLOAD_BYTES = 64 * 1024;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 60 * 60_000;
/** How long `not_yet` waits before asking again, unless `kick` asks sooner. */
export const NOT_YET_RETRY_MS = 30 * 60_000;
/** An event owed this long is logged as stuck once, and still tried. */
export const STUCK_AFTER_MS = 24 * 60 * 60_000;
/**
 * A handler that has not answered by then is logged as slow. Its key waits
 * for it all the same: delivering the key's next event beside it would break
 * one at a time per key.
 */
export const SLOW_HANDLER_MS = 15 * 60_000;

/** The wait after the `attempts`th failure: 30 s doubling to an hour, give or take a fifth. */
export function retryDelayMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, attempts - 1), MAX_RETRY_MS);
  return Math.round(base * (0.8 + 0.4 * random()));
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** An id for an event whose consumer names none: its type and payload. */
export function payloadEventId(event: Pick<BusEvent, "name" | "payload">): string {
  return createHash("sha256")
    .update(event.name)
    .update("\0")
    .update(JSON.stringify(event.payload))
    .digest("hex");
}

interface KeyState {
  running: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * The events core consumers must acknowledge. Publishing an event stores one
 * row for each consumer that takes it, in the same synchronous transaction,
 * before the bus hands it to routines and waits. A row stays until its
 * consumer answers taken or rejected, and is tried again after a restart.
 */
export class EventDeliveries {
  private readonly consumers = new Map<string, DeliveryConsumer>();
  private readonly keys = new Map<string, KeyState>();
  private readonly toldStuck = new Set<string>();
  /** Boot's async context: a handler runs outside the action that published its event. */
  private readonly outside = AsyncLocalStorage.snapshot();
  private started = false;
  private stopped = false;

  constructor(
    private readonly repo: EventDeliveriesRepository,
    private readonly options: { now?: () => number; random?: () => number } = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  register(consumer: DeliveryConsumer): void {
    if (this.consumers.has(consumer.name)) {
      throw new Error(`Event consumer ${consumer.name} is already registered`);
    }
    this.consumers.set(consumer.name, consumer);
  }

  /**
   * Stores the event for every consumer that takes it. Throws when it cannot
   * be stored, so the publish fails and its producer publishes it again.
   */
  accept(event: BusEvent): void {
    const rows: EventDeliveryInput[] = [];
    for (const consumer of this.consumers.values()) {
      let row: EventDeliveryInput | null;
      try {
        row = this.rowFor(consumer, event);
      } catch (error) {
        log.error("event consumer could not read an event", {
          consumer: consumer.name,
          eventName: event.name,
          error: messageOf(error),
        });
        continue;
      }
      if (row) rows.push(row);
    }
    if (rows.length === 0) return;
    this.repo.insertAll(rows);
    for (const row of rows) this.soon(row.consumer, row.deliveryKey);
  }

  private rowFor(consumer: DeliveryConsumer, event: BusEvent): EventDeliveryInput | null {
    if (!consumer.takes(event)) return null;
    const size = Buffer.byteLength(JSON.stringify(event.payload));
    if (size > MAX_DELIVERY_PAYLOAD_BYTES) {
      log.error("event too large to keep for its consumer", {
        consumer: consumer.name,
        eventName: event.name,
        bytes: size,
      });
      return null;
    }
    const at = new Date(this.now());
    return {
      consumer: consumer.name,
      eventId: consumer.idOf(event),
      topic: event.name,
      source: event.source,
      payload: event.payload,
      emittedAt: event.emittedAt,
      deliveryKey: consumer.keyOf(event),
      nextAttemptAt: at,
      createdAt: at,
    };
  }

  /** Starts delivering, first what a run before this one left owed. */
  start(): void {
    if (this.started) return;
    this.started = true;
    const owed = this.repo.keys();
    for (const { consumer, deliveryKey } of owed) {
      if (!this.consumers.has(consumer)) {
        log.warn("events owed to a consumer that is not registered", { consumer });
        continue;
      }
      this.soon(consumer, deliveryKey);
    }
    if (owed.length > 0) log.info("event deliveries resumed", { keys: owed.length });
  }

  /** Asks a consumer again now for every event it owes, such as once its connection works again. */
  kick(consumer: string): void {
    if (!this.consumers.has(consumer)) return;
    this.repo.dueNow(consumer, new Date(this.now()));
    for (const key of this.repo.keys()) {
      if (key.consumer === consumer) this.soon(consumer, key.deliveryKey);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const state of this.keys.values()) if (state.timer) clearTimeout(state.timer);
    this.keys.clear();
  }

  /** Delivers on a later tick, outside the caller's context: never inside the publish. */
  private soon(consumer: string, key: string): void {
    if (!this.started || this.stopped) return;
    this.outside(() => setImmediate(() => this.pump(consumer, key)));
  }

  private pump(consumer: string, key: string): void {
    if (this.stopped) return;
    const id = `${consumer}\0${key}`;
    let state = this.keys.get(id);
    if (!state) {
      state = { running: false, timer: null };
      this.keys.set(id, state);
    }
    if (state.running) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.running = true;
    const current = state;
    void this.drain(consumer, key)
      .catch((error: unknown) => {
        log.error("event delivery stopped", { consumer, error: messageOf(error) });
      })
      .finally(() => {
        current.running = false;
        this.schedule(consumer, key, id, current);
      });
  }

  /** Delivers one key's due rows in turn, until none is due. */
  private async drain(consumer: string, key: string): Promise<void> {
    for (;;) {
      const handler = this.consumers.get(consumer);
      if (!handler || this.stopped) return;
      const row = this.repo.nextDue(consumer, key, new Date(this.now()));
      if (!row) return;
      await this.deliver(handler, row);
    }
  }

  private schedule(consumer: string, key: string, id: string, state: KeyState): void {
    if (this.stopped) return;
    let at: Date | null;
    try {
      at = this.repo.nextAttemptAt(consumer, key);
    } catch (error) {
      log.error("event deliveries not read", { consumer, error: messageOf(error) });
      at = new Date(this.now() + FIRST_RETRY_MS);
    }
    if (!at) {
      this.keys.delete(id);
      return;
    }
    const wait = Math.min(Math.max(0, at.getTime() - this.now()), MAX_RETRY_MS);
    state.timer = setTimeout(() => {
      state.timer = null;
      this.pump(consumer, key);
    }, wait);
    state.timer.unref?.();
  }

  private async deliver(consumer: DeliveryConsumer, row: EventDeliveryRow): Promise<void> {
    const event: BusEvent = {
      name: row.topic,
      source: row.source,
      payload: row.payload,
      emittedAt: row.emittedAt,
    };
    let answer: DeliveryAnswer | null = null;
    let error: string | null = null;
    const slow = setTimeout(() => {
      log.warn("event consumer slow to answer, its key waits", {
        consumer: row.consumer,
        eventId: row.eventId,
        minutes: SLOW_HANDLER_MS / 60_000,
      });
    }, SLOW_HANDLER_MS);
    slow.unref?.();
    try {
      answer = await consumer.handle(event);
    } catch (thrown) {
      error = messageOf(thrown);
    } finally {
      clearTimeout(slow);
    }
    const fields = { consumer: row.consumer, eventId: row.eventId, topic: row.topic };
    if (answer === "taken" || answer === "rejected") {
      this.repo.delete(row.consumer, row.eventId);
      this.toldStuck.delete(`${row.consumer}\0${row.eventId}`);
      if (row.attempts > 0) log.info("event delivered after retries", { ...fields, answer });
      return;
    }
    const now = this.now();
    if (answer === "not_yet") {
      // Not yet is about the key, such as a mailbox whose connection is
      // broken, so the key's other events wait as well.
      this.repo.postpone(row.consumer, row.deliveryKey, new Date(now + NOT_YET_RETRY_MS));
    } else {
      const attempts = row.attempts + 1;
      const nextAttemptAt = new Date(now + retryDelayMs(attempts, this.options.random));
      this.repo.retryAt(row.consumer, row.eventId, { attempts, nextAttemptAt, lastError: error });
      log.warn("event delivery failed, will retry", {
        ...fields,
        attempts,
        retryAt: nextAttemptAt.toISOString(),
        error,
      });
    }
    const stuck = `${row.consumer}\0${row.eventId}`;
    if (now - row.createdAt.getTime() >= STUCK_AFTER_MS && !this.toldStuck.has(stuck)) {
      this.toldStuck.add(stuck);
      log.warn("event owed for over a day, still trying", {
        ...fields,
        since: row.createdAt.toISOString(),
        attempts: row.attempts,
        lastError: error ?? row.lastError,
      });
    }
  }
}
