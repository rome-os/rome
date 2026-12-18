import { Mutex } from "async-mutex";
import type { DeliveryAnswer, Handler, Subscription } from "../events/deliveries.js";
import type { Events } from "../events/events.js";

export class MailSubscriptions {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly locks = new Map<string, Mutex>();
  private readonly paused = new Map<string, ReturnType<typeof setTimeout>>();
  private generation = 0;
  private handler?: Handler;
  private started = false;

  constructor(
    private readonly events: Events,
    topics: string[],
  ) {
    this.add("provider:event:google.gmail_new_message");
    this.add("provider:event:microsoft.outlook_new_message");
    for (const topic of topics) this.add(topic);
  }

  add(topic: string) {
    if (this.subscriptions.has(topic)) return;
    const sub = this.events.subscribe(topic, `core:mail:${topic}`);
    this.subscriptions.set(topic, sub);
    if (this.started && this.handler) sub.attach(this.handler);
  }

  register(handler: Handler) {
    this.handler = async (event) => {
      const mailbox = event.data.mailboxId ?? event.data.emailAddress;
      if (typeof mailbox !== "string" || !mailbox.trim()) return handler(event);
      const key = JSON.stringify([event.topic, mailbox.trim().toLowerCase()]);
      const lock = this.locks.get(key) ?? new Mutex();
      this.locks.set(key, lock);
      try {
        return await lock.runExclusive(async (): Promise<DeliveryAnswer> => {
          if (this.events.isStopped || this.paused.has(key)) return "not_yet";
          const generation = this.generation;
          const answer = await handler(event);
          // Coalesce disconnected reads until reconnect or just before the first retry.
          if (answer === "not_yet" && generation === this.generation) {
            const timer = setTimeout(() => this.paused.delete(key), 20_000);
            timer.unref?.();
            this.paused.set(key, timer);
          }
          return answer;
        });
      } finally {
        if (!lock.isLocked() && this.locks.get(key) === lock) this.locks.delete(key);
      }
    };
  }

  start() {
    if (this.started || !this.handler) return;
    this.started = true;
    for (const sub of this.subscriptions.values()) sub.attach(this.handler);
  }

  retryNow() {
    this.generation++;
    for (const timer of this.paused.values()) clearTimeout(timer);
    this.paused.clear();
    for (const sub of this.subscriptions.values()) sub.retryNow();
  }
}
