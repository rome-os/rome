import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { and, eq, gt, inArray, lt, notExists } from "drizzle-orm";
import type { DrizzleDb } from "../db/index.js";
import { Subscription } from "./deliveries.js";
import { EventDeliveriesRepository } from "../db/repositories/event-deliveries.js";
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

export type Listener = (event: Event) => void | Promise<void>;

export type EventsErrorCode = "invalid_name" | "invalid_event";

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
/** How long a topic remembers an event id. Services repeat a delivery for up to seven days. */
const REPEAT_WINDOW_MS = 8 * 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;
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

function checkName(name: string, what: string): void {
  if (!NAME.test(name)) throw new EventsError("invalid_name", `invalid ${what} name: ${name}`);
}

/**
 * Events (docs/design/events.md): keeps each published event once, catches
 * repeats for eight days, and hands each event to listeners at most once.
 * Publishing is synchronous, so it joins a transaction the caller has open.
 *
 * Rome makes one per database. Telling a rolled-back publish from a later
 * one that took its seq relies on every publish going through this instance.
 */
export class Events {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly repo: EventDeliveriesRepository;

  subscribe(topic: string, name: string): Subscription {
    checkName(topic, "topic");
    checkName(name, "subscription");
    if (this.stopped) throw new Error("Events stopped");
    const current = this.subscriptions.get(name);
    const previous = current?.topic ?? this.repo.topic(name);
    if (previous !== undefined && previous !== topic)
      throw new Error(`Subscription ${name} belongs to ${previous}`);
    if (current) return current;
    const subscription = new Subscription(name, topic, this.repo, () => this.now());
    this.subscriptions.set(name, subscription);
    return subscription;
  }

  private readonly listeners = new Map<string, Set<Listener>>();
  /**
   * Publishes since the last flush, in publish order. One with no listeners
   * keeps only its seq: it is there to mark an earlier publish with that seq
   * as rolled back, and holds no data.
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
  private readonly pruneTimer: ReturnType<typeof setInterval>;

  constructor(
    private readonly db: DrizzleDb,
    private readonly options: { now?: () => number } = {},
  ) {
    this.repo = new EventDeliveriesRepository(db);
    this.repo.normalizeLegacyMailKeys();
    this.prune();
    this.pruneTimer = setInterval(() => this.prune(), PRUNE_EVERY_MS);
    this.pruneTimer.unref?.();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * Keeps an event on a topic; answers "repeat", and keeps nothing, when the
   * topic had this id first published less than eight days ago. Inside a
   * caller's transaction it is kept, and reaches listeners, only when that
   * commits. Throws an EventsError for a bad name, id, key, publisher or data.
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
    let data: EventData;
    try {
      // The JSON round trip is the value listeners get, own keys such as
      // `__proto__` included.
      const parsed: unknown = JSON.parse(JSON.stringify(event.data));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      data = parsed as EventData;
    } catch (error) {
      throw new EventsError("invalid_event", `data must be a JSON object: ${messageOf(error)}`);
    }
    const id = event.id ?? randomUUID();
    const at = new Date(this.now());
    const subscribers = [...this.subscriptions.values()].filter((s) => s.topic === topic);
    const result = this.db.transaction((tx) => {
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
      if (subscribers.length && Buffer.byteLength(JSON.stringify(data)) > 256 * 1024) {
        log.warn("event too large for subscriptions", {
          topic,
          id,
          subscriptions: subscribers.map((s) => s.name),
        });
        subscribers.length = 0;
      }
      const seq = tx
        .insert(eventsTable)
        .values({
          topic,
          eventId: id,
          publisher,
          orderingKey: orderingKey ?? null,
          data: subscribers.length ? data : {},
          publishedAt: at,
        })
        .returning({ seq: eventsTable.seq })
        .get().seq;
      for (const sub of subscribers) {
        tx.insert(eventDeliveries)
          .values({
            subscription: sub.name,
            // A key has one head until its last answer. Unkeyed events run independently.
            isHead:
              orderingKey === undefined ||
              !tx
                .select({ seq: eventDeliveries.seq })
                .from(eventDeliveries)
                .where(
                  and(
                    eq(eventDeliveries.subscription, sub.name),
                    eq(eventDeliveries.orderingKey, orderingKey),
                  ),
                )
                .limit(1)
                .get(),
            seq,
            orderingKey: orderingKey ?? null,
            nextAttemptAt: at,
          })
          .run();
      }
      return seq;
    });
    if (result === "repeat") return result;
    for (const sub of subscribers) sub.wake();
    // Only listeners there at publish time get the event.
    const listeners = [...(this.listeners.get(topic) ?? [])];
    this.pending.push(
      listeners.length === 0
        ? { seq: result }
        : {
            seq: result,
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
   * Hands published events on after the caller's code returns. A publish
   * inside a caller's transaction is committed or rolled back by then, since
   * a better-sqlite3 transaction cannot wait.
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
          if (committed.has(seq)) this.handOn(event, inContext, listeners);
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

  private handOn(event: Event, inContext: <R>(fn: () => R) => R, listeners: Listener[]): void {
    for (const listener of listeners) {
      // A listener may call stop; no listener runs after it.
      if (this.stopped) return;
      try {
        const done = inContext(() => listener(event));
        if (done instanceof Promise) {
          done.catch((error: unknown) =>
            log.error("event listener failed", {
              topic: event.topic,
              error: messageOf(error),
            }),
          );
        }
      } catch (error) {
        log.error("event listener failed", {
          topic: event.topic,
          error: messageOf(error),
        });
      }
    }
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

  /** Stops handing events on, also those already published. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.pruneTimer);
    await Promise.all([...this.subscriptions.values()].map((s) => s.stop()));
  }

  /**
   * Deletes events whose eight days are over. A failed prune is tried again
   * at the next hour; it must not end the process.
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
}
