import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "@rstest/core";
import { sql } from "drizzle-orm";
import { createTestDb } from "../test/db.js";
import { eventSubscriptions } from "./schema.js";

const MIGRATION = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../drizzle/system/0203_github_subscriptions_by_account.sql",
);

it("names the account in the ids of GitHub's subscriptions, once, and in no other", () => {
  const { db, close } = createTestDb();
  const put = (id: string, service: string, account: string) =>
    db.insert(eventSubscriptions).values({ id, service, account, event: "push", args: {} }).run();
  put("github_subscribe:repo:acme/web:push", "github", "Octocat");
  put("github_subscribe:org:acme:*", "github", "Octocat");
  put("wait:repo:acme/web:push", "github", "Octocat");
  put("mine", "github", "Octocat");
  put("wait:repo:acme/web", "forge", "Octocat");

  for (let twice = 0; twice < 2; twice++)
    for (const statement of readFileSync(MIGRATION, "utf8").split("--> statement-breakpoint"))
      db.run(sql.raw(statement));

  const ids = db.select().from(eventSubscriptions).all();
  expect(ids.map(({ id }) => id).sort()).toEqual([
    "github_subscribe:octocat:org:acme:*",
    "github_subscribe:octocat:repo:acme/web:push",
    "mine",
    "wait:octocat:repo:acme/web:push",
    "wait:repo:acme/web",
  ]);
  close();
});
