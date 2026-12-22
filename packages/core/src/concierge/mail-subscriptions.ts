import { MAIL_TOPICS } from "../connections/mail-watch.js";
import type { Handler, Subscription } from "../events/deliveries.js";
import type { Events } from "../events/events.js";

// Each provider reads from one connected account. A slow read on one topic
// must not occupy a slot on another, and a failed message retries independently.
export class MailSubscriptions {
  private readonly subscriptions: Subscription[];
  private pausedUntil = new Map<string, number>();
  private handler?: Handler;
  private started = false;

  constructor(events: Events) {
    this.subscriptions = Object.values(MAIL_TOPICS).map((topic) =>
      events.subscribe(topic, `core:mail:${topic}`),
    );
  }

  register(handler: Handler) {
    this.handler = async (event) => {
      // A reconnect replaces the map so a late answer cannot pause the new account.
      const paused = this.pausedUntil;
      if ((paused.get(event.topic) ?? 0) > Date.now()) return "not_yet";
      const answer = await handler(event);
      if (answer === "not_yet") paused.set(event.topic, Date.now() + 20_000);
      return answer;
    };
  }

  start() {
    if (this.started || !this.handler) return;
    this.started = true;
    for (const sub of this.subscriptions) sub.attach(this.handler, { serial: true });
  }

  retryNow() {
    this.pausedUntil = new Map();
    for (const sub of this.subscriptions) sub.retryNow();
  }
}
