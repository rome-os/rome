import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { EventSubscriptionsRepository } from "./repositories/event-subscriptions.js";

const MIGRATION = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../drizzle/system/0207_follow_only_followed_mail.sql",
);

it("drops the subscription Rome kept for each mailbox, and no other", () => {
  const { db, close } = createTestDb();
  const store = new EventSubscriptionsRepository(db);
  const kept = {
    id: "github:mei:acme/web:push",
    service: "github",
    account: "mei",
    event: "push",
    args: { repo: "acme/web" },
  };
  store.putSubscription(kept);
  for (const service of ["gmail", "outlook"])
    store.putSubscription({
      id: `core:new-mail:${service}:me@example.com`,
      service,
      account: "Me@example.com",
      event: "new_message",
      args: {},
    });
  db.run(sql.raw(readFileSync(MIGRATION, "utf8")));
  expect(["gmail", "outlook", "github"].flatMap((each) => store.subscriptionsTo(each))).toEqual([
    kept,
  ]);
  close();
});
