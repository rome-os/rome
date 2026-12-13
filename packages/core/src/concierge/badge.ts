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
 * Sends every push that carries `owner`'s count, one at a time, each counted
 * when its turn comes: an alert at once, with the count of that moment, and a
 * count alone once changes settle, which corrects it. A count counted later is
 * therefore never sent before one counted earlier.
 */
export class ConciergeBadge {
  /** Each person's sends, in the order they were asked for. */
  private readonly queues = new Map<ConciergeOwner, Promise<unknown>>();
  /** People whose count waits out the settle time. */
  private readonly waiting = new Set<ConciergeOwner>();
  private readonly setTimer: (fn: () => void, ms: number) => unknown;

  constructor(private readonly deps: ConciergeBadgeDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
  }

  /** `owner`'s count may have changed: it goes out alone once the settle time ends. */
  changed(owner: ConciergeOwner): void {
    if (this.waiting.has(owner)) return;
    this.waiting.add(owner);
    withoutSessionActor(() =>
      this.setTimer(() => {
        this.waiting.delete(owner);
        void this.withCount(owner, async (count) => {
          if (count === undefined) return;
          const recipient = recipientOf(owner);
          const outcome = await this.deps.notify.send({
            badge: count,
            ...(recipient !== undefined ? { recipient } : {}),
          });
          log.info("concierge badge", {
            recipient: recipient === undefined ? "guardian" : "visitor",
            outcome: outcome.kind,
          });
        });
      }, BADGE_SETTLE_MS),
    );
  }

  /**
   * Runs `send` after every earlier send to `owner` has ended, with their count
   * taken as it starts, or undefined when counting failed. Answers what `send`
   * answers; a failure of an earlier send holds no later one.
   */
  withCount<T>(owner: ConciergeOwner, send: (count: number | undefined) => Promise<T>): Promise<T> {
    const run = (this.queues.get(owner) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => send(await this.deps.total(owner).catch(() => undefined)));
    const queued = run.catch((error: unknown) =>
      log.warn("concierge badge failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    this.queues.set(owner, queued);
    void queued.then(() => {
      if (this.queues.get(owner) === queued) this.queues.delete(owner);
    });
    return run;
  }
}
