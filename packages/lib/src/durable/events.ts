// Durable event delivery: after an event is published, each subscriber
// registered at that moment handles it at least once. Built on durable jobs,
// one job per subscriber target. Contract: rome-os/rome#3411 D29 to D36.

import type { DurableJobs, JobKindOptions, JobOutcome } from "./jobs.js";

export interface DurableEvent<P = Record<string, unknown>> {
  /** Unique per published event. Subscribers deduplicate by it. */
  id: string;
  name: string;
  payload: P;
  /** Milliseconds since the epoch. */
  publishedAt: number;
}

export interface Subscriber<P = Record<string, unknown>> {
  /** Whether this subscriber wants `event`. Every event unless given. */
  accepts?(event: DurableEvent<P>): boolean;
  /**
   * The separate deliveries `event` makes to this subscriber, by name, when
   * it fans out to several targets such as one routine each. Each target is
   * its own job, so one failing target never runs another twice. One
   * delivery, under the empty name, unless given.
   */
  targets?(event: DurableEvent<P>): string[];
  /** Handles one delivery. Must be idempotent by `event.id` and `target`. */
  handle(event: DurableEvent<P>, target: string, signal: AbortSignal): Promise<JobOutcome | void>;
  options?: Omit<JobKindOptions, "batchSize">;
}

interface Delivery {
  event: DurableEvent<Record<string, unknown>>;
  target: string;
}

const kindOf = (subscriber: string) => `event:${subscriber}`;

export class DurableEvents<Tx = never> {
  private readonly subscribers = new Map<string, Subscriber<Record<string, unknown>>>();
  private readonly newId: () => string;
  private readonly now: () => number;

  constructor(
    private readonly jobs: DurableJobs<Tx>,
    options: { newId?: () => string; now?: () => number } = {},
  ) {
    this.newId = options.newId ?? (() => globalThis.crypto.randomUUID());
    this.now = options.now ?? Date.now;
  }

  /** Registers a subscriber under a stable name. Call before anything publishes and before the jobs start. */
  subscribe<P extends Record<string, unknown>>(name: string, subscriber: Subscriber<P>): void {
    if (this.subscribers.has(name)) throw new Error(`subscriber "${name}" is already registered`);
    const typed = subscriber as unknown as Subscriber<Record<string, unknown>>;
    this.subscribers.set(name, typed);
    this.jobs.register<Delivery>(
      kindOf(name),
      (job, signal) => typed.handle(job.payload.event, job.payload.target, signal),
      subscriber.options,
    );
  }

  /** Stores one delivery per accepting subscriber and target. Resolves once they are stored, without waiting for any subscriber. */
  async publish(event: {
    name: string;
    payload: Record<string, unknown>;
    id?: string;
  }): Promise<DurableEvent> {
    const published = this.stamp(event);
    await Promise.all(
      this.deliveries(published).map(({ subscriber, target }) =>
        this.jobs.enqueue(kindOf(subscriber), { event: published, target } satisfies Delivery, {
          dedupId: `${published.id}:${target}`,
        }),
      ),
    );
    return published;
  }

  /** Like {@link publish}, inside the caller's open transaction. */
  publishIn(
    tx: Tx,
    event: { name: string; payload: Record<string, unknown>; id?: string },
  ): DurableEvent {
    const published = this.stamp(event);
    for (const { subscriber, target } of this.deliveries(published)) {
      this.jobs.enqueueIn(tx, kindOf(subscriber), { event: published, target } satisfies Delivery, {
        dedupId: `${published.id}:${target}`,
      });
    }
    return published;
  }

  private stamp(event: {
    name: string;
    payload: Record<string, unknown>;
    id?: string;
  }): DurableEvent {
    return {
      id: event.id ?? this.newId(),
      name: event.name,
      payload: event.payload,
      publishedAt: this.now(),
    };
  }

  private deliveries(event: DurableEvent): { subscriber: string; target: string }[] {
    const out: { subscriber: string; target: string }[] = [];
    for (const [name, subscriber] of this.subscribers) {
      if (subscriber.accepts && !subscriber.accepts(event)) continue;
      for (const target of subscriber.targets ? subscriber.targets(event) : [""]) {
        out.push({ subscriber: name, target });
      }
    }
    return out;
  }
}
