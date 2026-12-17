import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { and, asc, eq, gt, inArray, lt, ne, notExists } from "drizzle-orm";
import type { DrizzleDb } from "../db/index.js";
import { eventDeliveries, events as eventsTable } from "../db/schema.js";
import { createLogger } from "../logger.js";

const log = createLogger("events");

// ---- Vocabulary (docs/design/events.md, Concepts) ----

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

/** Seqs read per query when checking which publishes were committed. */
const COMMITTED_CHUNK = 500;

/** Never throws: a thrown value may have no usable string form. */
function messageOf(error: unknown): string {
  try {
    return error instanceof Error ? String(error.message) : String(error);
  } catch {
    return "(error with no message)";
  }
}
/** A key for an event with no ordering key: its own, so it waits for nothing. */
const ownKey = (seq: number) => `\0${seq}`;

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
 * Events (docs/design/events.md): keeps each published event, owes it to
 * every subscription of its topic until a handler answers, and hands it to
 * listeners at most once. Publishing is synchronous, so it joins a
 * transaction the caller has open.
 *
 * Rome makes one per database. Telling a rolled-back publish from a later
 * one that took its seq relies on every publish going through this instance.
 */
export class Events {
  private readonly subscriptionsByTopic = new Map<string, Set<string>>();
  private readonly topicOf = new Map<string, string>();
  private readonly handles = new Map<string, Subscription>();
  private readonly attached = new Map<string, Attached>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly keys = new Map<string, KeyState>();
  private readonly toldStuck = new Set<string>();
  /**
   * Publishes since the last flush, in publish order. One that no listener or
   * subscription waits for keeps only its seq: it is there to mark an earlier
   * publish with that seq as rolled back, and holds no data.
   */
  private pending: (
    | { seq: number; handOn?: undefined }
    | {
        seq: number;
        handOn: { event: Event; inContext: <R>(fn: () => R) => R; listeners: Listener[] };
      }
  )[] = [];
  private flushing = false;
  private readonly outside = AsyncLocalStorage.snapshot();
  private stopped = false;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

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

  private remember(name: string, topic: string): void {
    this.topicOf.set(name, topic);
    let names = this.subscriptionsByTopic.get(topic);
    if (!names) this.subscriptionsByTopic.set(topic, (names = new Set()));
    names.add(name);
  }

  /**
   * Keeps an event on a topic and owes it to every subscription of the topic;
   * answers "repeat", and keeps nothing, when the topic had this id first
   * published less than eight days ago. Inside a caller's transaction it is
   * kept, and reaches listeners and handlers, only when that commits. Throws
   * an EventsError for a bad name, id, key, publisher or data.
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
      (typeof orderingKey !== "string" ||
        orderingKey.length < 1 ||
        orderingKey.length > MAX_ID ||
        !NAME.test(orderingKey))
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
      // The JSON round trip is the value listeners get, own keys such as
      // `__proto__` included.
      const parsed: unknown = JSON.parse(written);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      data = parsed as EventData;
    } catch (error) {
      throw new EventsError("invalid_event", `data must be a JSON object: ${messageOf(error)}`);
    }
    // Too big to owe to any subscription; listeners still get it.
    const tooBig = Buffer.byteLength(written) > MAX_DATA_BYTES;
    const id = event.id ?? randomUUID();
    const at = new Date(this.now());
    const subscriptions = [...(this.subscriptionsByTopic.get(topic) ?? [])];
    const owed = tooBig ? [] : subscriptions;
    const result = this.db.transaction((tx) => {
      // A repeat: the topic had this id first published less than eight days ago.
      const first = tx
        .select({ seq: eventsTable.seq })
        .from(eventsTable)
        .where(
          and(
            eq(eventsTable.topic, topic),
            eq(eventsTable.eventId, id),
            gt(eventsTable.publishedAt, new Date(at.getTime() - REPEAT_WINDOW_MS)),
          ),
        )
        .limit(1)
        .get();
      if (first) return "repeat" as const;
      // The event row is kept even when nobody is owed it: it is how a repeat
      // is caught, and how a hand-on after a rolled-back transaction is told apart.
      const { seq } = tx
        .insert(eventsTable)
        .values({
          topic,
          eventId: id,
          publisher,
          orderingKey: orderingKey ?? null,
          // Data is kept only while a subscription owes the event; listeners
          // get it from memory.
          data: owed.length > 0 ? data : {},
          publishedAt: at,
        })
        .returning({ seq: eventsTable.seq })
        .get();
      for (const name of owed) {
        tx.insert(eventDeliveries)
          .values({
            subscription: name,
            seq,
            deliveryKey: orderingKey ?? ownKey(seq),
            nextAttemptAt: at,
          })
          .run();
      }
      return seq;
    });
    if (result === "repeat") return result;
    const seq = result;
    if (tooBig && subscriptions.length > 0) {
      log.warn("event data over 256 KB, owed to no subscription", {
        topic,
        eventId: id,
        skipped: subscriptions,
      });
    }
    // Only listeners there at publish time get the event.
    const listeners = [...(this.listeners.get(topic) ?? [])];
    this.pending.push(
      listeners.length === 0 && owed.length === 0
        ? { seq }
        : {
            seq,
            handOn: {
              listeners,
              // Listeners run in the publisher's context, so a trace started by
              // the publish carries on into what they start.
              inContext: AsyncLocalStorage.snapshot(),
              event: {
                id,
                topic,
                publisher,
                publishedAt: at,
                ...(orderingKey ? { orderingKey } : {}),
                data,
              },
            },
          },
    );
    this.flushSoon();
    return "kept";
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
        // A seq is given again only after the publish that had it was rolled
        // back, and every publish since the last flush is in this batch, so
        // only the last publish with a seq can be the one kept. Which of them
        // were committed is read before any listener runs: a listener may
        // publish, and that publish can take a rolled-back seq of this batch.
        const last = new Map(batch.map((entry, i) => [entry.seq, i]));
        const mayHandOn = batch.flatMap((entry, i) =>
          last.get(entry.seq) === i && entry.handOn ? [{ seq: entry.seq, ...entry.handOn }] : [],
        );
        let committed: Set<number>;
        try {
          committed = this.committed(mayHandOn.map((entry) => entry.seq));
        } catch (error) {
          // Listeners get an event at most once, so an unreadable batch is
          // dropped rather than handed on unchecked.
          log.error("events not handed on: could not read which were kept", {
            events: mayHandOn.length,
            error: messageOf(error),
          });
          return;
        }
        for (const { seq, event, inContext, listeners } of mayHandOn) {
          if (committed.has(seq)) this.handOn(seq, event, inContext, listeners);
        }
      }),
    );
  }

  /** The seqs among these whose publish was committed. */
  private committed(seqs: number[]): Set<number> {
    const kept = new Set<number>();
    for (let i = 0; i < seqs.length; i += COMMITTED_CHUNK) {
      const rows = this.db
        .select({ seq: eventsTable.seq })
        .from(eventsTable)
        .where(inArray(eventsTable.seq, seqs.slice(i, i + COMMITTED_CHUNK)))
        .all();
      for (const row of rows) kept.add(row.seq);
    }
    return kept;
  }

  private handOn(
    seq: number,
    event: Event,
    inContext: <R>(fn: () => R) => R,
    listeners: Listener[],
  ): void {
    for (const listener of listeners) {
      // A listener may call stop; no listener runs after it.
      if (this.stopped) return;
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
    const key = event.orderingKey ?? ownKey(seq);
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
        .select({ topic: eventsTable.topic })
        .from(eventDeliveries)
        .innerJoin(eventsTable, eq(eventsTable.seq, eventDeliveries.seq))
        .where(and(eq(eventDeliveries.subscription, name), ne(eventsTable.topic, topic)))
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
      .where(and(eq(eventDeliveries.subscription, name), gt(eventDeliveries.nextAttemptAt, now)))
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

  /**
   * Hands the listener each event published on the topic from now until the
   * returned function is called, including one published before that call
   * and handed on after it. Nothing is kept for it: an event published while
   * Rome is down, or before this call, never reaches it.
   */
  listen(topic: string, listener: Listener): () => void {
    checkName(topic, "topic");
    let set = this.listeners.get(topic);
    if (!set) this.listeners.set(topic, (set = new Set()));
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(topic) === set) this.listeners.delete(topic);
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

  /**
   * Deletes events over eight days old that no subscription still owes. A
   * failed prune is tried again at the next hour; it must not end the process.
   */
  private prune(): void {
    try {
      this.db
        .delete(eventsTable)
        .where(
          and(
            lt(eventsTable.publishedAt, new Date(this.now() - REPEAT_WINDOW_MS)),
            notExists(
              this.db
                .select({ seq: eventDeliveries.seq })
                .from(eventDeliveries)
                .where(eq(eventDeliveries.seq, eventsTable.seq)),
            ),
          ),
        )
        .run();
    } catch (error) {
      log.warn("events prune failed", { error: messageOf(error) });
    }
  }

  // ---- Delivery: one key at a time, at most MAX_IN_FLIGHT per subscription ----

  private resume(name: string): void {
    const keys = this.db
      .selectDistinct({ key: eventDeliveries.deliveryKey })
      .from(eventDeliveries)
      .where(eq(eventDeliveries.subscription, name))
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
      .where(and(eq(eventDeliveries.subscription, name), eq(eventDeliveries.deliveryKey, key)))
      .orderBy(asc(eventDeliveries.seq))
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
          seq: row.seq,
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
        // Keys waiting for a slot go before this key's next event, so a busy
        // key does not keep the slot from them.
        for (const next of [...attached.waiting]) {
          if (attached.running.size >= MAX_IN_FLIGHT) break;
          attached.waiting.delete(next);
          this.pump(name, next);
        }
        if (retryIn !== null && retryIn > 0) this.wake(name, key, current, this.now() + retryIn);
        else this.pump(name, key);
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
    const stored = this.db.select().from(eventsTable).where(eq(eventsTable.seq, row.seq)).get();
    // Never without its event: an event is deleted only once nobody owes it.
    if (!stored) throw new Error(`owed event ${row.seq} is missing`);
    const event: Event = {
      id: stored.eventId,
      topic: stored.topic,
      publisher: stored.publisher,
      publishedAt: stored.publishedAt,
      ...(stored.orderingKey ? { orderingKey: stored.orderingKey } : {}),
      data: stored.data as EventData,
    };
    let answer: Answer | null = null;
    let error: string | null = null;
    const slow = setTimeout(
      () => log.warn("event handler still running", { subscription: name, eventId: event.id }),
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
    const where = and(eq(eventDeliveries.subscription, name), eq(eventDeliveries.seq, row.seq));
    if (answer === "taken" || answer === "rejected") {
      this.db.transaction((tx) => {
        tx.delete(eventDeliveries).where(where).run();
        // The last answer clears the data: nobody reads it again.
        tx.update(eventsTable)
          .set({ data: {} })
          .where(
            and(
              eq(eventsTable.seq, row.seq),
              notExists(
                tx
                  .select({ seq: eventDeliveries.seq })
                  .from(eventDeliveries)
                  .where(eq(eventDeliveries.seq, row.seq)),
              ),
            ),
          )
          .run();
      });
      if (answer === "rejected")
        log.warn("event rejected", { subscription: name, eventId: event.id });
      this.toldStuck.delete(`${name}\0${row.seq}`);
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
        eventId: event.id,
        attempts,
        error,
      });
    }
    const stuck = `${name}\0${row.seq}`;
    if (this.now() - stored.publishedAt.getTime() >= STUCK_AFTER_MS && !this.toldStuck.has(stuck)) {
      this.toldStuck.add(stuck);
      log.warn("event owed for over a day, still trying", {
        subscription: name,
        eventId: event.id,
        attempts,
        lastError: error ?? row.lastError,
      });
    }
    return delay;
  }
}
