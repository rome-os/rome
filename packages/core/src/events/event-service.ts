import type { EventPublisher } from "@rome-os/app-runtime";
import type { Events } from "./events.js";

/** How an action publishes an event to {@link Events}. In a worker, a proxy of the same
 *  {@link EventPublisher} stands in for it. */
export class EventService implements EventPublisher {
  constructor(private readonly events: Events) {}

  async publish(event: {
    name: string;
    source: string;
    payload?: Record<string, unknown>;
    id?: string;
  }): Promise<{ accepted: true }> {
    this.publishNow(event);
    return { accepted: true };
  }

  /** {@link publish} for a caller in core, which may have a transaction open: the event is
   *  kept, and reaches anyone, only when that commits. */
  publishNow(event: {
    name: string;
    source: string;
    payload?: Record<string, unknown>;
    id?: string;
  }): void {
    this.events.publish(event.name, {
      id: event.id,
      publisher: event.source,
      data: event.payload ?? {},
    });
  }
}
