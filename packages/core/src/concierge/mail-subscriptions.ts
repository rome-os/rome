import type { Handler, Subscription } from "../events/deliveries.js";
import type { Events } from "../events/events.js";
import { MAILBOXES } from "./new-mail.js";

// A slow read on one topic must not occupy a slot on another, and a failed message
// retries independently. A mailbox that cannot be read yet pauses alone.
export class MailSubscriptions {
  private readonly subscriptions: Subscription[];
  /** By topic and mailbox address. */
  private pausedUntil = new Map<string, number>();
  private handler?: Handler;
  private started = false;

  constructor(events: Events) {
    this.subscriptions = MAILBOXES.map(({ topic }) =>
      events.subscribe(topic, `core:mail:${topic}`),
    );
  }

  register(handler: Handler) {
    this.handler = async (event) => {
      // A reconnect replaces the map so a late answer cannot pause the new account.
      const paused = this.pausedUntil;
      const { emailAddress } = event.data;
      const address = typeof emailAddress === "string" ? emailAddress.trim().toLowerCase() : "";
      const mailbox = `${event.topic} ${address}`;
      if ((paused.get(mailbox) ?? 0) > Date.now()) return "not_yet";
      const answer = await handler(event);
      if (answer === "not_yet") paused.set(mailbox, Date.now() + 20_000);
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
