import type { Handler, Subscription } from "../events/deliveries.js";
import type { Events } from "../events/events.js";

const builtin = new Set([
  "provider:event:google.gmail_new_message",
  "provider:event:microsoft.outlook_new_message",
]);

// Each provider reads from one connected account. A slow read on one topic
// must not occupy a slot on another, and a failed message retries independently.
export class MailSubscriptions {
  private readonly subscriptions = new Map<string, Subscription>();
  private pausedUntil = new Map<string, number>();
  private handler?: Handler;
  private started = false;

  constructor(
    private readonly events: Events,
    topics: string[],
  ) {
    for (const topic of builtin) this.add(topic);
    for (const topic of topics) this.add(topic);
  }

  add(topic: string) {
    if (this.subscriptions.has(topic)) return;
    const sub = this.events.subscribe(topic, `core:mail:${topic}`);
    this.subscriptions.set(topic, sub);
    if (this.started && this.handler) sub.attach(this.handler, { serial: true });
  }

  register(handler: Handler) {
    this.handler = async (event) => {
      const address = event.data.emailAddress;
      if (builtin.has(event.topic) && (typeof address !== "string" || !address.trim()))
        return "rejected";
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
    for (const sub of this.subscriptions.values()) sub.attach(this.handler, { serial: true });
  }

  retryNow() {
    this.pausedUntil = new Map();
    for (const sub of this.subscriptions.values()) sub.retryNow();
  }
}
