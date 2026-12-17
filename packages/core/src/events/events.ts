import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { and, asc, count, eq, gt, lt, min, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { DrizzleDb } from "../db/index.js";
import { eventDeliveries } from "../db/schema.js";
import { createLogger } from "../logger.js";

const log = createLogger("events");

// ---- Vocabulary (docs: watch-into-core/events.md, Terms) ----

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type EventData = { [k: string]: Json };

export type NewEvent = {
  /** Leave it out for an event that is new each time it is published. */
  id?: string;
  orderingKey?: string;
  /** Who publishes it: an app's id or the name of a part of Rome. Not checked. */
  publisher: string;
  /** Kept as JSON writes it: a `Date` becomes its string, an `undefined` field is left out. */
  data: Record<string, unknown>;
};

export type Event = {
  id: string;
  topic: string;
  publisher: string;
  publishedAt: Date;
  orderingKey?: string;
  data: EventData;
};

export type Answer = "taken" | "rejected" | "not_yet";
export type Handler = (event: Event) => Promise<Answer>;
export type Listener = (event: Event) => void | Promise<void>;

export interface Subscription {
  /** Gives the handler what the subscription owes, from now on. */
  attach(handler: Handler): void;
  /** Stops giving events to the handler; what is owed stays owed. */
  detach(): void;
  /** Gives what is owed now, without waiting out the delay. */
  retryNow(): void;
}

export type EventsErrorCode =
  | "invalid_name"
  | "invalid_event"
  | "name_on_other_topic"
  | "already_attached";

export class EventsError extends Error {
  constructor(
    readonly code: EventsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "EventsError";
  }
}

const jsonObject = z.record(z.string(), z.json());

// ---- Fixed numbers (events.md, Decisions) ----

/** At least one character, and no control characters. */
const NAME = /^[^\x00-\x1f\x7f]+$/;
const MAX_ID = 200;
/** The most an event's data can hold, written as JSON. */
export const MAX_DATA_BYTES = 256 * 1024;
/** How long a topic remembers an event id. Services repeat a delivery for up to seven days. */
export const REPEAT_WINDOW_MS = 8 * 24 * 60 * 60_000;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_MS = 60 * 60_000;
/** At most this many events of one subscription are with its handler at once. */
export const MAX_IN_FLIGHT = 10;
const STUCK_AFTER_MS = 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;
/** A handler still running after this long is logged once. */
const SLOW_AFTER_MS = 15 * 60_000;
/** How long `stop` waits for running handlers. */
const STOP_WAIT_MS = 30_000;

/** The wait after the `attempts`th try that was not taken: 30 s doubling, give or take a fifth, never over an hour. */
export function retryDelayMs(attempts: number, random: () => number = Math.random): number {
  const base = Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, attempts - 1), MAX_RETRY_MS);
  return Math.min(Math.round(base * (0.8 + 0.4 * random())), MAX_RETRY_MS);
}

/** The consumer of a publish's own record: kept eight days, owed to nobody. */
const RECORD = "";

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** A key for an event with no ordering key: its own, so it waits for nothing. */
const ownKey = (id: string) => `\0${id}`;

function checkName(name: string, what: string): void {
  if (!NAME.test(name)) throw new EventsError("invalid_name", `invalid ${what} name: ${name}`);
}

interface Attached {
  handler: Handler;
  /** In-flight deliveries, so `stop` can wait for them. */
  running: Set<Promise<void>>;
  /** Keys waiting for a free slot. */
  waiting: Set<string>;
}

interface KeyState {
  running: boolean;
  /** `retryNow` came while the handler ran: a not yet is tried again at once. */
  retry: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Events (watch-into-core/events.md): keeps each published event, owes it to
 * every subscription of its topic until a handler answers, and hands it to
 * listeners at most once. Publishing is synchronous, so it joins a
 * transaction the caller has open.
 */
export class Events {
  private readonly subscriptionsByTopic = new Map<string, Set<string>>();
  private readonly topicOf = new Map<string, string>();
  private readonly handles = new Map<string, Subscription>();
  private readonly attached = new Map<string, Attached>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly keys = new Map<string, KeyState>();
  private readonly toldStuck = new Set<string>();
  /** Committed events not yet handed to listeners and subscriptions, in publish order. */
  private pending: {
    event: Event;
    inContext: <R>(fn: () => R) => R;
    listeners: Listener[];
  }[] = [];
  private flushing = false;
  private readonly outside = AsyncLocalStorage.snapshot();
  private stopped = false;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  /** The last publish time given, so each is later than the one before. */
  private lastAt = 0;

  constructor(
    private readonly db: DrizzleDb,
    private readonly options: { now?: () => number; random?: () => number } = {},
  ) {
    this.prune();
    this.pruneTimer = setInterval(() => this.prune(), PRUNE_EVERY_MS);
    this.pruneTimer.unref?.();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** Now, but later than any publish before, so a publish time names one publish. */
  private publishTime(): Date {
    this.lastAt = Math.max(this.now(), this.lastAt + 1);
    return new Date(this.lastAt);
  }

  private remember(name: string, topic: string): void {
    this.topicOf.set(name, topic);
    let names = this.subscriptionsByTopic.get(topic);
    if (!names) this.subscriptionsByTopic.set(topic, (names = new Set()));
    names.add(name);
  }

  /**
   * Keeps an event on a topic and owes it to every subscription of the topic;
   * answers "repeat", and keeps nothing, when the topic had this id within
   * eight days. Inside a caller's transaction it is kept when that commits.
   */
  publish(topic: string, event: NewEvent): "kept" | "repeat" {
    checkName(topic, "topic");
    if (
      event.id !== undefined &&
      (typeof event.id !== "string" || event.id.length < 1 || event.id.length > MAX_ID)
    ) {
      throw new EventsError("invalid_event", `event id must be 1–${MAX_ID} characters`);
    }
    const { orderingKey, publisher } = event;
    if (
      orderingKey !== undefined &&
      (orderingKey.length < 1 || orderingKey.length > MAX_ID || !NAME.test(orderingKey))
    ) {
      throw new EventsError(
        "invalid_event",
        `ordering key must be 1–${MAX_ID} characters with no control characters`,
      );
    }
    if (typeof publisher !== "string" || publisher.length < 1 || publisher.length > MAX_ID) {
      throw new EventsError("invalid_event", `publisher must be 1–${MAX_ID} characters`);
    }
    let written: string;
    let data: EventData;
    try {
      written = JSON.stringify(event.data);
      data = jsonObject.parse(JSON.parse(written)) as EventData;
    } catch (error) {
      throw new EventsError("invalid_event", `data must be a JSON object: ${messageOf(error)}`);
    }
    // Too big to keep for every subscription, but listeners still hear it:
    // the mail store skipped large mail the same way before Events.
    const tooBig = Buffer.byteLength(written) > MAX_DATA_BYTES;
    const id = event.id ?? randomUUID();
    const at = this.publishTime();
    const subscriptions = [...(this.subscriptionsByTopic.get(topic) ?? [])];
    const owe = (tx: Pick<DrizzleDb, "insert">, name: string) =>
      tx
        .insert(eventDeliveries)
        .values({
          consumer: name,
          eventId: id,
          topic,
          source: publisher,
          payload: data,
          emittedAt: at.toISOString(),
          deliveryKey: orderingKey ?? ownKey(id),
          // `at` can run a little ahead of the clock; the event is due now.
          nextAttemptAt: new Date(this.now()),
          createdAt: at,
        })
        // Owed still from a publish whose record was pruned after eight days.
        .onConflictDoNothing()
        .run();
    const { result, late } = this.db.transaction((tx) => {
      const where = and(
        eq(eventDeliveries.topic, topic),
        eq(eventDeliveries.eventId, id),
        eq(eventDeliveries.consumer, RECORD),
      );
      let record = tx
        .select({ payload: eventDeliveries.payload, createdAt: eventDeliveries.createdAt })
        .from(eventDeliveries)
        .where(where)
        .get();
      if (record && record.createdAt.getTime() < this.now() - REPEAT_WINDOW_MS) {
        // The hourly prune has not reached it yet, but the topic no longer
        // remembers the id.
        tx.delete(eventDeliveries).where(where).run();
        record = undefined;
      }
      if (record) {
        // A repeat. A subscription made since the first publish has not had
        // the event, so it is owed now: a mailbox's first mail, published
        // before its topic had a subscription, comes again with Gmail's retry.
        const had = new Set((record.payload.subscriptions as string[] | undefined) ?? []);
        const late = subscriptions.filter((name) => !had.has(name));
        if (!tooBig) for (const name of late) owe(tx, name);
        if (late.length > 0) {
          tx.update(eventDeliveries)
            .set({ payload: { subscriptions: [...had, ...late] } })
            .where(where)
            .run();
        }
        return { result: "repeat" as const, late };
      }
      // The record is kept also for an event without an id: it is how a
      // hand-on after a rolled-back transaction is told apart, and it names
      // the subscriptions that were owed the event.
      tx.insert(eventDeliveries)
        .values({
          consumer: RECORD,
          eventId: id,
          topic,
          source: publisher,
          payload: { subscriptions },
          emittedAt: at.toISOString(),
          deliveryKey: "",
          nextAttemptAt: at,
          createdAt: at,
        })
        .run();
      if (!tooBig) for (const name of subscriptions) owe(tx, name);
      return { result: "kept" as const, late: [] };
    });
    if (tooBig) {
      const skipped = result === "kept" ? subscriptions : late;
      if (skipped.length > 0) {
        log.warn("event data over 256 KB, owed to no subscription", {
          topic,
          eventId: id,
          skipped,
        });
      }
    } else if (late.length > 0) {
      const key = orderingKey ?? ownKey(id);
      this.outside(() => setImmediate(() => late.forEach((name) => this.pump(name, key))));
    }
    if (result === "kept") {
      this.pending.push({
        // Only listeners attached at publish time get the event.
        listeners: [...(this.listeners.get(topic) ?? [])],
        // Listeners run in the publisher's context, so a trace started by the
        // publish carries on into what they start.
        inContext: AsyncLocalStorage.snapshot(),
        event: {
          id,
          topic,
          publisher,
          publishedAt: at,
          ...(orderingKey ? { orderingKey } : {}),
          data,
        },
      });
      this.flushSoon();
    }
    return result;
  }

  /**
   * Hands committed events on after the caller's code returns. A publish
   * inside a caller's transaction is committed or rolled back by then, since
   * a better-sqlite3 transaction cannot wait; an event whose id is not kept
   * with its publish time was rolled back and goes nowhere.
   */
  private flushSoon(): void {
    if (this.flushing) return;
    this.flushing = true;
    this.outside(() =>
      setImmediate(() => {
        this.flushing = false;
        const batch = this.pending;
        this.pending = [];
        if (this.stopped) return;
        for (const { event, inContext, listeners } of batch) {
          this.handOn(event, inContext, listeners);
        }
      }),
    );
  }

  private handOn(event: Event, inContext: <R>(fn: () => R) => R, listeners: Listener[]): void {
    const kept = this.db
      .select({ at: eventDeliveries.emittedAt })
      .from(eventDeliveries)
      .where(
        and(
          eq(eventDeliveries.topic, event.topic),
          eq(eventDeliveries.eventId, event.id),
          eq(eventDeliveries.consumer, RECORD),
        ),
      )
      .get();
    if (!kept || kept.at !== event.publishedAt.toISOString()) return;
    const current = this.listeners.get(event.topic);
    for (const listener of listeners) {
      if (!current?.has(listener)) continue;
      try {
        const done = inContext(() => listener(event));
        if (done instanceof Promise) {
          done.catch((error: unknown) =>
            log.error("event listener failed", { topic: event.topic, error: messageOf(error) }),
          );
        }
      } catch (error) {
        log.error("event listener failed", { topic: event.topic, error: messageOf(error) });
      }
    }
    const key = event.orderingKey ?? ownKey(event.id);
    for (const name of this.subscriptionsByTopic.get(event.topic) ?? []) this.pump(name, key);
  }

  /**
   * The named subscription on a topic. It owes every event published after
   * this call, and what it was still owed when Rome last stopped. Code makes
   * it at boot, before anything publishes, so it misses nothing.
   */
  subscribe(topic: string, name: string): Subscription {
    checkName(topic, "topic");
    checkName(name, "subscription");
    const kept =
      this.topicOf.get(name) ??
      this.db
        .select({ topic: eventDeliveries.topic })
        .from(eventDeliveries)
        .where(and(eq(eventDeliveries.consumer, name), ne(eventDeliveries.topic, topic)))
        .get()?.topic;
    if (kept !== undefined && kept !== topic) {
      throw new EventsError("name_on_other_topic", `subscription ${name} is on topic ${kept}`);
    }
    if (kept === undefined) this.remember(name, topic);
    let handle = this.handles.get(name);
    if (!handle) {
      handle = {
        attach: (handler) => this.attach(name, handler),
        detach: () => this.detach(name),
        retryNow: () => this.retryNow(name),
      };
      this.handles.set(name, handle);
    }
    return handle;
  }

  private attach(name: string, handler: Handler): void {
    if (!this.topicOf.has(name)) return;
    if (this.attached.has(name)) {
      throw new EventsError("already_attached", `subscription ${name} already has a handler`);
    }
    this.attached.set(name, { handler, running: new Set(), waiting: new Set() });
    this.resumeSoon(name);
  }

  private detach(name: string): void {
    this.attached.delete(name);
    for (const [id, state] of this.keys) {
      if (!id.startsWith(`${name}\0`)) continue;
      if (state.timer) clearTimeout(state.timer);
      if (!state.running) this.keys.delete(id);
    }
  }

  private retryNow(name: string): void {
    if (!this.topicOf.has(name)) return;
    const now = new Date(this.now());
    this.db
      .update(eventDeliveries)
      .set({ nextAttemptAt: now })
      .where(and(eq(eventDeliveries.consumer, name), gt(eventDeliveries.nextAttemptAt, now)))
      .run();
    for (const [id, state] of this.keys) {
      if (id.startsWith(`${name}\0`) && state.running) state.retry = true;
    }
    this.resumeSoon(name);
  }

  /**
   * Resumes on the next turn, outside the caller's context: called inside a
   * caller's transaction, a resume now would hand over rows that may yet be
   * rolled back.
   */
  private resumeSoon(name: string): void {
    this.outside(() => setImmediate(() => this.resume(name)));
  }

  listen(topic: string, listener: Listener): () => void {
    checkName(topic, "topic");
    let set = this.listeners.get(topic);
    if (!set) this.listeners.set(topic, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  /**
   * Stops handing events on, and resolves once every running handler has
   * answered, or after 30 seconds. An answer after that is not kept, so the
   * event is given again after a restart.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    for (const state of this.keys.values()) if (state.timer) clearTimeout(state.timer);
    const running = [...this.attached.values()].flatMap((a) => [...a.running]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([
      Promise.allSettled(running).then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), STOP_WAIT_MS);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    if (!waited) log.warn("stopped with event handlers still running");
    this.attached.clear();
    this.keys.clear();
  }

  private prune(): void {
    this.db
      .delete(eventDeliveries)
      .where(
        and(
          eq(eventDeliveries.consumer, RECORD),
          lt(eventDeliveries.createdAt, new Date(this.now() - REPEAT_WINDOW_MS)),
        ),
      )
      .run();
  }

  // ---- Delivery: one key at a time, at most MAX_IN_FLIGHT per subscription ----

  private resume(name: string): void {
    const keys = this.db
      .selectDistinct({ key: eventDeliveries.deliveryKey })
      .from(eventDeliveries)
      .where(eq(eventDeliveries.consumer, name))
      .all();
    for (const { key } of keys) this.pump(name, key);
  }

  /** Starts the key's oldest owed event if it is due and a slot is free; answers whether it started one. */
  private pump(name: string, key: string): boolean {
    if (this.stopped) return false;
    const attached = this.attached.get(name);
    if (!attached) return false;
    const id = `${name}\0${key}`;
    let state = this.keys.get(id);
    if (!state) this.keys.set(id, (state = { running: false, retry: false, timer: null }));
    if (state.running) return false;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    const row = this.db
      .select()
      .from(eventDeliveries)
      .where(and(eq(eventDeliveries.consumer, name), eq(eventDeliveries.deliveryKey, key)))
      .orderBy(asc(sql`rowid`))
      .limit(1)
      .get();
    if (!row) {
      this.keys.delete(id);
      return false;
    }
    if (row.nextAttemptAt.getTime() > this.now()) {
      this.wake(name, key, state, row.nextAttemptAt.getTime());
      return false;
    }
    if (attached.running.size >= MAX_IN_FLIGHT) {
      attached.waiting.add(key);
      return false;
    }
    state.running = true;
    state.retry = false;
    const current = state;
    const delivery = this.deliver(name, attached, row, current)
      .catch((error: unknown) => {
        // The answer could not be kept: the event stays owed and is tried
        // again after the first delay.
        log.error("could not keep an event handler's answer", {
          subscription: name,
          eventId: row.eventId,
          error: messageOf(error),
        });
        return FIRST_RETRY_MS;
      })
      .then((retryIn) => {
        current.running = false;
        attached.running.delete(delivery);
        if (this.attached.get(name) !== attached) {
          // Detached while it ran: a handler attached since takes the key on.
          this.keys.delete(id);
          this.pump(name, key);
          return;
        }
        if (retryIn !== null && retryIn > 0) this.wake(name, key, current, this.now() + retryIn);
        else this.pump(name, key);
        // Fill the freed slots with waiting keys that are due.
        for (const next of [...attached.waiting]) {
          if (attached.running.size >= MAX_IN_FLIGHT) break;
          attached.waiting.delete(next);
          this.pump(name, next);
        }
      });
    attached.running.add(delivery);
    return true;
  }

  private wake(name: string, key: string, state: KeyState, at: number): void {
    if (state.timer) clearTimeout(state.timer);
    const wait = Math.min(Math.max(0, at - this.now()), MAX_RETRY_MS);
    state.timer = setTimeout(() => {
      state.timer = null;
      this.pump(name, key);
    }, wait);
    state.timer.unref?.();
  }

  /** Gives one event to the handler and keeps its answer; answers the wait before the key's next try, or null to go on now. */
  private async deliver(
    name: string,
    attached: Attached,
    row: typeof eventDeliveries.$inferSelect,
    state: KeyState,
  ): Promise<number | null> {
    const event: Event = {
      id: row.eventId,
      topic: row.topic,
      publisher: row.source,
      publishedAt: row.createdAt,
      ...(row.deliveryKey.startsWith("\0") ? {} : { orderingKey: row.deliveryKey }),
      data: row.payload as EventData,
    };
    let answer: Answer | null = null;
    let error: string | null = null;
    const slow = setTimeout(
      () => log.warn("event handler still running", { subscription: name, eventId: row.eventId }),
      SLOW_AFTER_MS,
    );
    slow.unref?.();
    try {
      answer = await this.outside(() => attached.handler(event));
    } catch (thrown) {
      error = messageOf(thrown);
    } finally {
      clearTimeout(slow);
    }
    // A detached or deleted subscription's answer, or one after stop, changes nothing.
    if (this.attached.get(name) !== attached) return null;
    const where = and(eq(eventDeliveries.consumer, name), eq(eventDeliveries.eventId, row.eventId));
    if (answer === "taken" || answer === "rejected") {
      this.db.delete(eventDeliveries).where(where).run();
      if (answer === "rejected")
        log.warn("event rejected", { subscription: name, eventId: row.eventId });
      this.toldStuck.delete(`${name}\0${row.eventId}`);
      return null;
    }
    const attempts = row.attempts + 1;
    const delay = state.retry ? 0 : retryDelayMs(attempts, this.options.random);
    this.db
      .update(eventDeliveries)
      .set({ attempts, nextAttemptAt: new Date(this.now() + delay), lastError: error })
      .where(where)
      .run();
    if (error !== null) {
      log.warn("event handler failed, will retry", {
        subscription: name,
        eventId: row.eventId,
        attempts,
        error,
      });
    }
    const stuck = `${name}\0${row.eventId}`;
    if (this.now() - row.createdAt.getTime() >= STUCK_AFTER_MS && !this.toldStuck.has(stuck)) {
      this.toldStuck.add(stuck);
      log.warn("event owed for over a day, still trying", {
        subscription: name,
        eventId: row.eventId,
        attempts,
        lastError: error ?? row.lastError,
      });
    }
    return delay;
  }
}
