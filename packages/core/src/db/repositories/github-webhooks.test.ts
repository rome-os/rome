import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "../../test/db.js";
import { GithubWebhooks } from "./github-webhooks.js";

let test: TestDb;
beforeEach(() => {
  test = createTestDb();
});
afterEach(() => test.close());

const connectorSecret = (value: string) => {
  test.db.run(
    sql`CREATE TABLE connector__settings (key text PRIMARY KEY NOT NULL, value text NOT NULL)`,
  );
  test.db.run(sql`INSERT INTO connector__settings VALUES ('githubWebhookSecret', ${value})`);
};

it("has no secret before the first subscription, then keeps the one it makes", () => {
  const store = new GithubWebhooks(test.db);
  expect(store.secret()).toBeUndefined();
  const made = store.ensureSecret();
  expect(made).toMatch(/^[0-9a-f]{64}$/);
  expect(new GithubWebhooks(test.db).secret()).toBe(made);
  expect(store.ensureSecret()).toBe(made);
});

it("takes over the Connector's secret once, and leaves it for an older version", () => {
  connectorSecret("made-by-the-connector");
  const store = new GithubWebhooks(test.db);
  expect(store.ensureSecret()).toBe("made-by-the-connector");
  expect(test.db.get(sql`SELECT value FROM connector__settings`)).toEqual({
    value: "made-by-the-connector",
  });
  test.db.run(sql`DELETE FROM connector__settings`);
  expect(store.secret()).toBe("made-by-the-connector");
});

it("owes nothing from the Connector's table of before its outbox", () => {
  test.db.run(sql`CREATE TABLE connector__emitted_events (
    event_id text PRIMARY KEY NOT NULL, topic text NOT NULL, provider text NOT NULL,
    event_type text NOT NULL, received_at integer NOT NULL, payload_json text NOT NULL)`);
  test.db.run(sql`INSERT INTO connector__emitted_events
    VALUES ('old', 'provider:event:github.push', 'github', 'push', unixepoch(), '{}')`);
  expect(new GithubWebhooks(test.db).owed(new Date())).toEqual([]);
});

it("lists the GitHub events the Connector still owes, oldest first", () => {
  const store = new GithubWebhooks(test.db);
  const now = new Date("2026-12-22T12:00:00Z");
  expect(store.owed(now)).toEqual([]);

  test.db.run(sql`CREATE TABLE connector__emitted_events (
    event_id text PRIMARY KEY NOT NULL, topic text NOT NULL, provider text NOT NULL,
    event_type text NOT NULL, received_at integer NOT NULL, payload_json text NOT NULL,
    published_at integer, next_attempt_at integer, publish_attempts integer DEFAULT 0 NOT NULL)`);
  const seconds = Math.floor(now.getTime() / 1000);
  const insert = (
    id: string,
    { provider = "github", age = 60, published = null as number | null, attempts = 0 } = {},
  ) =>
    test.db.run(sql`INSERT INTO connector__emitted_events
      VALUES (${id}, ${`provider:event:${provider}.push`}, ${provider}, 'push', ${seconds - age},
        ${JSON.stringify({ id })}, ${published}, ${seconds + 600}, ${attempts})`);
  insert("later", { age: 10 });
  // Its publisher may have died with a claim on it, so a claim holds nothing back.
  insert("earlier", { age: 20, attempts: 4 });
  insert("published", { published: seconds });
  insert("given-up", { attempts: 5 });
  insert("expired", { age: 25 * 3600 });
  insert("linear", { provider: "linear" });

  expect(store.owed(now)).toEqual([
    { id: "earlier", topic: "provider:event:github.push", payload: { id: "earlier" } },
    { id: "later", topic: "provider:event:github.push", payload: { id: "later" } },
  ]);
});
