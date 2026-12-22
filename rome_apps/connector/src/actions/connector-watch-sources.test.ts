import type { ActionConfig, AppActionRuntimeDeps } from "@rome-os/app-runtime";
import { expect, it } from "@rstest/core";
import { EventsRepo } from "../api/events-repo.js";
import { emittedEvents } from "../db/schema.js";
import { fakeCoreComposio } from "../testing/core-composio.js";
import { connectorDb } from "../testing/db.js";
import { createAction } from "./connector-watch-sources/index.js";

it("offers nothing to follow, and publishes the events still owed", async () => {
  const { db, close } = connectorDb();
  try {
    await new EventsRepo(db).insertEventIfAbsent({
      eventId: "google:mei@example.com:m1",
      topic: "provider:event:google.gmail_new_message",
      provider: "google",
      eventType: "gmail_new_message",
      receivedAt: new Date(),
      payloadJson: JSON.stringify({ messageId: "m1" }),
    });
    const composio = fakeCoreComposio({ accounts: () => ({ ready: true, accounts: [] }) });
    const published: unknown[] = [];
    const deps = {
      appContext: {
        db,
        log: { info() {}, warn() {}, error() {}, debug() {} },
        runAction: async (name: string, args: Record<string, unknown>) => {
          if (name !== "system:publish_event") return composio(name, args);
          published.push(args);
          return { status: "ok" };
        },
      },
    } as unknown as AppActionRuntimeDeps;
    const result = await createAction({} as ActionConfig, deps).execute({});
    expect(result).toMatchObject({ status: "ok", data: { watch: [] } });
    // A Rome that comes straight from a version whose follows could name GitHub
    // still ends them, with a notice (concierge/service-follows.ts).
    expect(result).toMatchObject({
      data: { retires: expect.arrayContaining([{ source: "github", label: "GitHub" }]) },
    });
    expect(published).toEqual([
      expect.objectContaining({
        id: "google:mei@example.com:m1",
        source: "connector",
        payload: expect.objectContaining({ messageId: "m1" }),
      }),
    ]);
    const [row] = await db.connection.select().from(emittedEvents);
    expect(row.publishedAt).not.toBeNull();
  } finally {
    close();
  }
});
