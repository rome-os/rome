import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { createTestDb, type TestDb } from "../test/db.js";
import { Events } from "./events.js";

const dir = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle/system");
const MIGRATIONS = ["0177_event_deliveries.sql"].map((file) =>
  readFileSync(resolve(dir, file), "utf8"),
);
const GMAIL = "provider:event:google.gmail_new_message";

/** The database as it was before the upgrade: the old delivery table, beside events already kept. */
function beforeUpgrade(sqlite: Database.Database): void {
  sqlite.exec("DROP TABLE event_deliveries;");
  sqlite.exec(`CREATE TABLE event_deliveries (
    consumer text NOT NULL, event_id text NOT NULL, topic text NOT NULL, source text NOT NULL,
    payload text NOT NULL, emitted_at text NOT NULL, delivery_key text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL, next_attempt_at integer NOT NULL, last_error text,
    created_at integer NOT NULL, PRIMARY KEY(consumer, event_id))`);
}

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

  it("owes mail owed before the upgrade once, ahead of new mail of the same mailbox", async () => {
    const sqlite = (testDb.db as unknown as { $client: Database.Database }).$client;
    beforeUpgrade(sqlite);
    const at = Date.now() - 60_000;
    // Events kept before the upgrade, one of them since pruned: moved mail
    // takes seqs after both.
    for (const id of ["kept", "pruned"]) {
      sqlite
        .prepare(
          "INSERT INTO events (topic, event_id, publisher, data, published_at) VALUES (?, ?, 'shop', '{}', ?)",
        )
        .run("order.created", id, at);
    }
    sqlite.exec("DELETE FROM events WHERE event_id = 'pruned'");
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
    for (const migration of MIGRATIONS) {
      for (const statement of migration.split("--> statement-breakpoint")) sqlite.exec(statement);
    }
    expect(
      sqlite.prepare("SELECT seq, event_id, ordering_key, data FROM events ORDER BY seq").all(),
    ).toEqual([
      { seq: 1, event_id: "kept", ordering_key: null, data: "{}" },
      {
        seq: 3,
        event_id: JSON.stringify(["a@x.com", "old"]),
        ordering_key: "a@x.com",
        data: JSON.stringify({ emailAddress: "A@x.com", messageId: "old" }),
      },
    ]);
    expect(
      sqlite.prepare("SELECT subscription, seq, attempts FROM event_deliveries").all(),
    ).toEqual([{ subscription: `core:mail:${GMAIL}`, seq: 3, attempts: 3 }]);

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
    // The old mail is still backing off, so the new mail waits behind it.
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
