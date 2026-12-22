import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { expect, it } from "@rstest/core";

const MIGRATION = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../drizzle/system",
  "0187_follow_inbox_decision.sql",
);
const MINUTE = 60_000;
const DAY = 86_400_000;
const NOW = 100 * DAY;

it("marks what triage ignored before the decision was kept, for each owner", () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.exec(`
      CREATE TABLE source_records (
        source text, account text, message_id text, occurred_at integer, collected_at integer
      );
      CREATE TABLE concierge_follow_items (owner_key text, event_id text);
      CREATE TABLE events (seq integer, event_id text);
      CREATE TABLE event_deliveries (seq integer);
      INSERT INTO events VALUES (1, 'google:me@x.io:ignored'), (2, 'google:Me@x.io:owed'),
        (3, 'microsoft:graph-mailbox-id:owed-outlook');
      INSERT INTO event_deliveries VALUES (2), (3);
    `);
    sqlite.exec(
      readFileSync(join(dirname(MIGRATION), "0186_follow_inbox.sql"), "utf8").replaceAll(
        "--> statement-breakpoint",
        "",
      ),
    );
    const record = sqlite.prepare(
      "INSERT INTO source_records VALUES ('google', 'Me@x.io', ?, ?, ?)",
    );
    for (const [id, age] of [
      ["latest", 0],
      ["maybe-waiting", 5 * MINUTE],
      ["ignored", 60 * MINUTE],
      ["kept", 60 * MINUTE],
      ["waiting", 60 * MINUTE],
      ["owed", 60 * MINUTE],
      ["too-old", 3 * DAY],
    ] as const)
      record.run(id, NOW - age, NOW - age);
    sqlite.exec(
      `INSERT INTO source_records VALUES ('microsoft', 'me@y.io', 'owed-outlook', ${NOW - 60 * MINUTE}, ${NOW - 60 * MINUTE})`,
    );
    const item = sqlite.prepare("INSERT INTO concierge_follow_items VALUES (?, ?)");
    item.run("guardian", "google:me@x.io:kept");
    item.run("visitor:ann", "google:me@x.io:ignored");
    const inbox = sqlite.prepare(
      "INSERT INTO concierge_follow_inbox (owner_key, event_id, received_at, triaged_at) VALUES (?, ?, 1, ?)",
    );
    inbox.run("guardian", "google:me@x.io:waiting", null);
    inbox.run("guardian", "triaged-ignored", 2);
    inbox.run("guardian", "google:me@x.io:kept", 2);

    for (const statement of readFileSync(MIGRATION, "utf8").split("--> statement-breakpoint"))
      sqlite.exec(statement);

    expect(
      sqlite
        .prepare(
          "SELECT owner_key || ' ' || event_id FROM concierge_follow_inbox WHERE decision = 'ignore' ORDER BY 1",
        )
        .pluck()
        .all(),
    ).toEqual([
      "guardian google:me@x.io:ignored",
      "guardian triaged-ignored",
      "visitor:ann google:me@x.io:kept",
      "visitor:ann google:me@x.io:waiting",
    ]);
    expect(
      sqlite
        .prepare("SELECT event_id FROM concierge_follow_inbox WHERE triaged_at IS NULL")
        .pluck()
        .all(),
    ).toEqual(["google:me@x.io:waiting"]);
  } finally {
    sqlite.close();
  }
});
