import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb } from "../../test/db.js";
import { settings, watchState } from "../schema.js";
import { MailWatches } from "./mail-watches.js";

const SECRET = "s".repeat(64);
const URL = "https://relay.test/h/mailbox.signature/apps/connector/google";

let test: TestDb;
let watches: MailWatches;
beforeEach(() => {
  test = createTestDb();
  watches = new MailWatches(test.db);
});
afterEach(() => test.close());

const set = (key: string, value: unknown) =>
  test.db.insert(settings).values({ key, value, updatedAt: new Date() }).run();
/** The Connector's own settings hold JSON as text. */
const connectorSet = (key: string, value: unknown) => {
  test.db.run(
    sql`CREATE TABLE IF NOT EXISTS connector__settings (key text PRIMARY KEY NOT NULL, value text NOT NULL)`,
  );
  test.db.run(
    sql`INSERT INTO connector__settings (key, value) VALUES (${key}, ${JSON.stringify(value)})`,
  );
};

it("takes over Gmail's watch where the Connector stopped, once", () => {
  set("gmailWatches", [
    { emailAddress: "Mei@example.com", depositUrl: URL, depositSecret: SECRET },
  ]);
  connectorSet("googleHistory", {
    "mei@example.com": { historyId: "42", connectionId: "google-1" },
  });
  watches.adopt("google");
  const adopted = {
    connectionId: "google-1",
    mailbox: "mei@example.com",
    emailAddress: "mei@example.com",
    secret: SECRET,
    position: { historyId: "42" },
  };
  expect(watches.list("google")[0]).toEqual(adopted);
  watches.put("google", { ...adopted, position: { historyId: "50" } });
  watches.adopt("google");
  expect(watches.list("google")[0]?.position).toEqual({ historyId: "50" });
  // The old rows stay for an older version.
  expect(
    test.db
      .select()
      .from(settings)
      .all()
      .map((row) => row.key),
  ).toContain("gmailWatches");
});

it("does not take over again a watch that was removed", () => {
  set("gmailWatches", [
    { emailAddress: "mei@example.com", depositUrl: URL, depositSecret: SECRET },
  ]);
  connectorSet("googleHistory", {
    "mei@example.com": { historyId: "42", connectionId: "google-1" },
  });
  watches.adopt("google");
  watches.remove("google", "google-1");
  watches.adopt("google");
  expect(watches.list("google")[0]).toBeUndefined();
});

it("takes over Outlook's watch with its subscription, delta tokens and floor", () => {
  const subscription = {
    subscriptionId: "sub-1",
    clientState: "state-1",
    notificationUrl: "https://microsoft.gateway.test/n",
  };
  set("outlookWatches", [
    {
      mailboxId: "0003bffd",
      emailAddress: "mei@example.com",
      depositUrl: URL,
      depositSecret: SECRET,
      ...subscription,
    },
  ]);
  const since = "2026-12-20T00:00:00.000Z";
  const floor = "2026-12-22T00:00:00.000Z";
  connectorSet("microsoftDelta", {
    "0003bffd": {
      link: { round: "delta", state: { $deltatoken: "d1" } },
      since,
      floor,
      connectionId: "microsoft-1",
      emailAddress: "mei@example.com",
    },
  });
  watches.adopt("microsoft");
  expect(watches.list("microsoft")[0]).toEqual({
    connectionId: "microsoft-1",
    mailbox: "0003bffd",
    emailAddress: "mei@example.com",
    secret: SECRET,
    position: { link: { $deltatoken: "d1" }, since, floor },
    subscription,
  });
});

it("takes nothing over without a watch, or without its place", () => {
  watches.adopt("google");
  set("gmailWatches", [
    { emailAddress: "mei@example.com", depositUrl: URL, depositSecret: SECRET },
  ]);
  watches.adopt("google");
  connectorSet("googleHistory", { "other@example.com": { historyId: "1", connectionId: "g" } });
  watches.adopt("google");
  expect(watches.list("google")[0]).toBeUndefined();
});

it("gives a watch kept for its kind to its connection, beside another's", () => {
  const watch = (connectionId: string) => ({
    connectionId,
    mailbox: `${connectionId}@example.com`,
    emailAddress: `${connectionId}@example.com`,
    secret: SECRET,
    position: { historyId: "42" },
  });
  test.db
    .insert(watchState)
    .values({ kind: "google", key: "mailbox", value: watch("google-1") })
    .run();
  watches.adopt("google");
  watches.put("google", watch("google-2"));
  watches.put("google", watch("google-1"));
  expect(watches.list("google")).toEqual([watch("google-1"), watch("google-2")]);
});
