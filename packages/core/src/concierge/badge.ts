// Keeps each person's app icon count in step with their unread Concierge
// messages (docs/domains/chats.md#app-icon-badge). Their phone and desktop app
// show the number Rome Cloud last pushed; nothing on them adds counts up.

import { withoutSessionActor } from "../access/session-actor.js";
import type { SendOutcome, SystemNotifyContent } from "../instance/notify-client.js";
import { createLogger } from "../logger.js";
import type { ConciergeOwner } from "../webchat/owner.js";
import { recipientOf } from "./owners.js";

const log = createLogger("concierge-badge");

/** Changes within this long of the first one go out as one count. */
export const BADGE_SETTLE_MS = 3_000;

export interface ConciergeBadgeDeps {
  notify: { send(content: SystemNotifyContent): Promise<SendOutcome> };
  /** `owner`'s unread messages across their Concierge chats. */
  total: (owner: ConciergeOwner) => Promise<number>;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

/**
 * Pushes `owner`'s unread count whenever it may have changed: after a message
 * in one of their chats and after they read one. The count goes out alone,
 * with nothing to show, unless an alert just carried the same number.
 */
export class ConciergeBadge {
  /** The count each person's devices last got. */
  private readonly sent = new Map<ConciergeOwner, number>();
  /** People whose count waits out the settle time. */
  private readonly waiting = new Set<ConciergeOwner>();
  private readonly setTimer: (fn: () => void, ms: number) => unknown;

  constructor(private readonly deps: ConciergeBadgeDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
  }

  /** `owner`'s count may have changed: it goes out once the settle time ends. */
  changed(owner: ConciergeOwner): void {
    if (this.waiting.has(owner)) return;
    this.waiting.add(owner);
    withoutSessionActor(() =>
      this.setTimer(() => {
        this.waiting.delete(owner);
        void this.push(owner).catch((error: unknown) =>
          log.warn("concierge badge failed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }, BADGE_SETTLE_MS),
    );
  }

  /** The count an alert to `owner` carries now. */
  async forAlert(owner: ConciergeOwner): Promise<number> {
    return await this.deps.total(owner);
  }

  /** An alert carried `count` to `owner`'s devices. */
  delivered(owner: ConciergeOwner, count: number): void {
    this.sent.set(owner, count);
  }

  private async push(owner: ConciergeOwner): Promise<void> {
    const count = await this.deps.total(owner);
    if (this.sent.get(owner) === count) return;
    const recipient = recipientOf(owner);
    const outcome = await this.deps.notify.send({
      badge: count,
      ...(recipient !== undefined ? { recipient } : {}),
    });
    if (outcome.kind === "ok") this.sent.set(owner, count);
    log.info("concierge badge", {
      recipient: recipient === undefined ? "guardian" : "visitor",
      outcome: outcome.kind,
    });
  }
}
