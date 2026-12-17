import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { createTestDb, type TestDb } from "../test/db.js";
import { Events } from "./events.js";

const MIGRATION = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../drizzle/system/0177_curved_dragon_lord.sql",
  ),
  "utf8",
);
const GMAIL = "provider:event:google.gmail_new_message";

describe("mail upgrade migration", () => {
  let testDb: TestDb;
  let events: Events;

  beforeEach(() => {
    rs.useFakeTimers({ now: new Date("2026-12-17T00:00:00Z") });
    testDb = createTestDb();
  });
  afterEach(async () => {
    await events?.stop();
    testDb.close();
    rs.useRealTimers();
  });

  it("puts mail owed before the upgrade in line ahead of new mail of the same mailbox", async () => {
    const sqlite = (testDb.db as unknown as { $client: Database.Database }).$client;
    const at = Date.now() - 60_000;
    sqlite
      .prepare(
        "INSERT INTO event_deliveries (consumer, event_id, topic, source, payload, emitted_at, delivery_key, attempts, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 3, ?, ?)",
      )
      .run(
        "core:mail",
        JSON.stringify([GMAIL, "a@x.com", "old"]),
        GMAIL,
        "connector",
        JSON.stringify({ emailAddress: "A@x.com", messageId: "old" }),
        new Date(at).toISOString(),
        JSON.stringify([GMAIL, "a@x.com"]),
        Date.now() + 60 * 60_000,
        at,
      );
    for (const statement of MIGRATION.split("--> statement-breakpoint")) sqlite.exec(statement);

    events = new Events(testDb.db, { random: () => 0.5 });
    const subscription = events.subscribe(GMAIL, `core:mail:${GMAIL}`);
    events.publish(GMAIL, {
      id: JSON.stringify(["a@x.com", "new"]),
      orderingKey: "a@x.com",
      publisher: "connector",
      data: { emailAddress: "a@x.com", messageId: "new" },
    });
    const seen: string[] = [];
    subscription.attach(async (event) => {
      seen.push(String(event.data.messageId));
      return "taken";
    });
    // The old row is still backing off, so the new mail waits behind it.
    await rs.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([]);
    subscription.retryNow();
    await rs.advanceTimersByTimeAsync(0);
    expect(seen).toEqual(["old", "new"]);
    // The Connector publishing the old mail again is a repeat.
    expect(
      events.publish(GMAIL, {
        id: JSON.stringify(["a@x.com", "old"]),
        orderingKey: "a@x.com",
        publisher: "connector",
        data: {},
      }),
    ).toBe("repeat");
  });
});
