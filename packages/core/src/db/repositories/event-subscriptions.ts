import { eq } from "drizzle-orm";
import type { EventStore, Subscription } from "../../connections/connection-layer/following.js";
import type { DrizzleDb } from "../index.js";
import { connectionSyncStates, eventSubscriptions } from "../schema.js";

export class EventSubscriptionsRepository implements EventStore {
  constructor(
    private readonly db: DrizzleDb,
    /** Answers what to store for `state`, which takes the place of `before`. What it writes
     *  itself is in the same transaction. */
    private readonly toStore: (connectionId: string, state: unknown, before: unknown) => unknown = (
      _,
      state,
    ) => state,
  ) {}

  subscription(id: string): Subscription | undefined {
    return this.db.select().from(eventSubscriptions).where(eq(eventSubscriptions.id, id)).get();
  }

  subscriptionsTo(service: string): Subscription[] {
    return this.db
      .select()
      .from(eventSubscriptions)
      .where(eq(eventSubscriptions.service, service))
      .all();
  }

  putSubscription(subscription: Subscription): void {
    this.db
      .insert(eventSubscriptions)
      .values(subscription)
      .onConflictDoUpdate({ target: eventSubscriptions.id, set: subscription })
      .run();
  }

  removeSubscription(id: string): void {
    this.db.delete(eventSubscriptions).where(eq(eventSubscriptions.id, id)).run();
  }

  syncStateOf(connectionId: string): unknown {
    const row = this.db
      .select({ state: connectionSyncStates.state })
      .from(connectionSyncStates)
      .where(eq(connectionSyncStates.connectionId, connectionId))
      .get();
    return row?.state ?? null;
  }

  putSyncState(connectionId: string, next: unknown): void {
    if (next === null || next === undefined) {
      this.db
        .delete(connectionSyncStates)
        .where(eq(connectionSyncStates.connectionId, connectionId))
        .run();
      return;
    }
    const state = this.toStore(connectionId, next, this.syncStateOf(connectionId));
    this.db
      .insert(connectionSyncStates)
      .values({ connectionId, state })
      .onConflictDoUpdate({ target: connectionSyncStates.connectionId, set: { state } })
      .run();
  }
}
