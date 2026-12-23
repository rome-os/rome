import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { expect, it } from "@rstest/core";
import { MailSubscriptions } from "../concierge/mail-subscriptions.js";
import { Events } from "../events/events.js";
import { createTestDb } from "../test/db.js";
import { routines } from "./schema.js";

const migrationOf = (name: string) =>
  resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle/system", name);

it.each([
  [
    "Gmail",
    "0198_gmail_new_message_topic.sql",
    "provider:event:google.gmail_new_message",
    "provider:event:gmail.new_message",
  ],
  [
    "Outlook",
    "0199_outlook_new_message_topic.sql",
    "provider:event:microsoft.outlook_new_message",
    "provider:event:outlook.new_message",
  ],
])("moves routines, waits and mail still to be taken to %s's new topic, and nothing else", async (_name, file, OLD, NEW) => {
  const { db, close } = createTestDb();
  const migrate = () => {
    for (const statement of readFileSync(migrationOf(file), "utf8").split(
      "--> statement-breakpoint",
    ))
      db.run(sql.raw(statement));
  };
  const routine = (id: string, trigger: object, args: unknown = {}) =>
    db
      .insert(routines)
      .values({ id, name: id, trigger, actionName: "system:summon", args, createdAt: new Date() })
      .run();
  const filter = [{ field: "emailAddress", equals: "me@example.com" }];
  routine("mail", { type: "event-bus", eventName: OLD, filter });
  routine("wait", { type: "event-bus", eventName: OLD, once: true }, { waitingFor: OLD });
  routine("push", { type: "event-bus", eventName: "provider:event:github.push" });
  routine("daily", { type: "schedule", cron: "0 9 * * *" }, ["about", OLD]);
  const before = new Events(db);
  before.subscribe(OLD, `core:mail:${OLD}`);
  before.publish(OLD, { id: "old:me:m1", publisher: "connector", data: { messageId: "m1" } });
  await before.stop();

  migrate();
  migrate();

  const now = Object.fromEntries(
    db
      .select()
      .from(routines)
      .all()
      .map(({ id, trigger, args }) => [id, { trigger, args }]),
  );
  expect(now).toEqual({
    mail: { trigger: { type: "event-bus", eventName: NEW, filter }, args: {} },
    wait: { trigger: { type: "event-bus", eventName: NEW, once: true }, args: { waitingFor: NEW } },
    push: { trigger: { type: "event-bus", eventName: "provider:event:github.push" }, args: {} },
    daily: { trigger: { type: "schedule", cron: "0 9 * * *" }, args: ["about", OLD] },
  });
  const events = new Events(db);
  const taken: unknown[] = [];
  const mail = new MailSubscriptions(events);
  mail.register(({ topic, data }) => {
    taken.push({ topic, data });
    return "taken";
  });
  mail.start();
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  expect(taken).toEqual([{ topic: NEW, data: { messageId: "m1" } }]);
  await events.stop();
  close();
});
