import type { Handler, Subscription } from "../events/deliveries.js";
import type { Events } from "../events/events.js";

export class MailSubscriptions {
  private readonly subscriptions = new Map<string, Subscription>();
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
    this.handler = handler;
  }

  start() {
    if (this.started || !this.handler) return;
    this.started = true;
    for (const sub of this.subscriptions.values()) sub.attach(this.handler);
  }

  retryNow() {
    for (const sub of this.subscriptions.values()) sub.retryNow();
  }
}
