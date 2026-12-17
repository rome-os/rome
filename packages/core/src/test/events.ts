import type { DrizzleDb } from "../db/index.js";
import { Events } from "../events/events.js";
import { createTestDb } from "./db.js";

/** Events on a test database, started, with a publish by name as apps do. */
export function testEvents(db?: DrizzleDb) {
  const events = new Events(db ?? createTestDb().db);
  return {
    events,
    publish(event: {
      name: string;
      source?: string;
      payload?: Record<string, unknown>;
      id?: string;
    }) {
      return events.publish(event.name, {
        ...(event.id ? { id: event.id } : {}),
        publisher: event.source ?? "test",
        data: event.payload ?? {},
      });
    },
  };
}

export type TestEvents = ReturnType<typeof testEvents>;

/** Lets Events hand committed events on: it does so on the next turn of the loop. */
export const eventsHandedOn = () => new Promise<void>((resolve) => setImmediate(resolve));
