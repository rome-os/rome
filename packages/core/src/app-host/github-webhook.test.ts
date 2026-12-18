import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "@rstest/core";
import { sql } from "drizzle-orm";
import { createTestDb } from "../test/db.js";
import { eventsHandedOn } from "../test/events.js";
import { EventCatalog } from "../event-catalog.js";
import { EventService } from "../events/event-service.js";
import { Events } from "../events/events.js";
import { AppApiDispatcher, type RomeAppApiRequest } from "./api.js";
import { appMailboxReceiver } from "./mailbox-receiver.js";
import { buildRelayReplayRequest } from "../relay/drainer.js";
import { mailboxRequest } from "../relay/router.js";
import type { AppCatalog } from "../apps/catalog.js";
import { githubWebhook } from "../connections/github/webhook.js";

const key = "test signing secret";
const payload = { action: "opened", repository: { full_name: "Org/Repo" }, issue: { number: 7 } };
const body = Buffer.from(JSON.stringify(payload));
const headers = {
  "X-GitHub-Event": "Issues",
  "X-GitHub-Delivery": "guid",
  "X-Hub-Signature-256": "sha256=" + createHmac("sha256", key).update(body).digest("hex"),
};
const direct: RomeAppApiRequest = {
  method: "POST",
  path: ["webhook"],
  headers,
  body,
  query: new URLSearchParams(),
  caller: { kind: "anonymous" },
};
const frame = { seq: 1, receivedAt: 0, path: "/h/m", method: "POST", headers, body };
const app = {
  appId: "connector",
  manifest: {},
  api: { entryPath: "/must-not-load-the-old-writer", relayWebhook: "/webhook" },
};
const catalog = { get: () => app, listResolved: () => [app] } as unknown as AppCatalog;
let t: ReturnType<typeof createTestDb>;
let events: Events;
let service: EventService;
let hooks: ReturnType<typeof githubWebhook>;
let dispatcher: AppApiDispatcher;
let heard: unknown[];
const send = (request = direct) => dispatcher.dispatch("connector", request);
const history = () => t.db.all(sql`SELECT * FROM connector__emitted_events`);
beforeEach(() => {
  t = createTestDb();
  for (const name of [
    "0000_absurd_loners",
    "0001_purge_orphaned_api_key",
    "0002_outbox_publish_state",
  ]) {
    const source = readFileSync(
      new URL(
        "../../../../rome_apps/connector/src/db/migrations/" + name + ".sql",
        import.meta.url,
      ),
      "utf8",
    );
    for (const stmt of source.split("--> statement-breakpoint"))
      if (stmt.trim()) t.db.run(sql.raw(stmt));
  }
  t.db.run(sql`INSERT INTO connector__settings VALUES('githubWebhookSecret',${key},0)`);
  events = new Events(t.db);
  service = new EventService(events, new EventCatalog());
  hooks = githubWebhook(t.db, service, () => true);
  heard = [];
  events.listen("provider:event:github.issues", (e) => {
    heard.push([e.publisher, e.id, e.data]);
  });
  dispatcher = new AppApiDispatcher(catalog, {
    db: t.db,
    connectorWebhook: hooks.receive,
  } as ConstructorParameters<typeof AppApiDispatcher>[1]);
});
afterEach(() => {
  events.stop();
  t.close();
});

it("publishes once across relay and HTTP addresses and keeps only published history", async () => {
  const named = appMailboxReceiver(catalog, dispatcher, "connector")!;
  const signal = new AbortController().signal;
  const bare = buildRelayReplayRequest(
    {
      connectUrl: "ws://localhost",
      targetAppId: "connector",
      targetPath: ["webhook"],
      drainKey: "test",
    },
    frame,
  );
  const early = send();
  expect(await named.receive(mailboxRequest(frame, ["github"]), signal)).toBe("not_yet");
  expect((await send(bare)).status).toBe(503);
  expect(history()).toEqual([]);
  hooks.start();
  expect(await (await early).json()).toEqual({ ok: true, deduped: false });
  expect(await named.receive(mailboxRequest(frame, ["github"]), signal)).toBe("taken");
  expect(await (await send(bare)).json()).toEqual({ ok: true, deduped: true });
  expect(await (await send({ ...direct, path: ["webhook", "github"] })).json()).toEqual({
    ok: true,
    deduped: true,
  });
  await eventsHandedOn();
  expect(heard).toEqual([["connector", "guid", payload]]);
  expect(history()).toEqual([
    expect.objectContaining({
      event_id: "guid",
      topic: "provider:event:github.issues",
      published_at: expect.any(Number),
      payload_json: JSON.stringify(payload),
    }),
  ]);
});
it("verifies the original bytes even for a ping, rejects missing IDs and rereads the key", async () => {
  const ping = { ...direct, headers: { ...headers, "X-GitHub-Event": "ping" } };
  expect((await send({ ...ping, body: Buffer.concat([body, Buffer.from(" ")]) })).status).toBe(401);
  expect(await (await send(ping)).json()).toEqual({ ok: true, ping: true });
  expect((await send({ ...direct, headers: { ...headers, "X-GitHub-Delivery": "" } })).status).toBe(
    400,
  );
  t.db.run(sql`DELETE FROM connector__settings`);
  expect((await send()).status).toBe(401);
  expect(history()).toEqual([]);
});
it("leaves another service's path, agentmail, non-POST requests and unknown paths to Connector", () => {
  const handle = hooks.receive;
  for (const path of [
    ["webhook", "google"],
    ["webhook", "microsoft"],
    ["webhook", "composio"],
    ["webhook", "other"],
    ["webhook", "github", "x"],
    ["events"],
  ])
    expect(handle({ ...direct, path })).toBeUndefined();
  expect(
    handle({ ...direct, headers: { ...headers, "x-rome-mail-source": "agentmail" } }),
  ).toBeUndefined();
  expect(handle({ ...direct, method: "GET" })).toBeUndefined();
  expect(handle({ ...direct, headers: {} })).toBeUndefined();
});
it("does not overtake a pending claim or overwrite its original payload", async () => {
  hooks.start();
  t.db.run(
    sql`INSERT INTO connector__emitted_events(event_id,topic,provider,event_type,received_at,payload_json,next_attempt_at) VALUES('guid','provider:event:github.issues','github','issues',1,'{}',99)`,
  );
  expect(await (await send()).json()).toEqual({ ok: true, deduped: true });
  await eventsHandedOn();
  expect(heard).toEqual([]);
  expect(history()[0]).toMatchObject({
    payload_json: "{}",
    next_attempt_at: 99,
    published_at: null,
  });
});

it("keeps the relay delivery retryable after a failed insert and leaves no history until commit", async () => {
  hooks.start();
  const named = appMailboxReceiver(catalog, dispatcher, "connector")!;
  const deliver = () =>
    named.receive(mailboxRequest(frame, ["github"]), new AbortController().signal);
  t.db.run(
    sql`CREATE TRIGGER interrupt BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'retry'); END`,
  );
  await expect(deliver()).rejects.toThrow("retry");
  expect(history()).toEqual([]);
  t.db.run(sql`DROP TRIGGER interrupt`);
  expect(await deliver()).toBe("taken");
  await eventsHandedOn();
  expect(heard).toEqual([["connector", "guid", payload]]);
});
it("releases pending direct requests without consuming an ID when stopped", async () => {
  const before = send();
  hooks.stop();
  expect((await before).status).toBe(503);
  expect((await send()).status).toBe(503);
  expect(history()).toEqual([]);
});

it("retains the 500 most recent history entries and every older pending row", async () => {
  hooks.start();
  t.db.run(sql`WITH RECURSIVE ids(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM ids WHERE n<500)
 INSERT INTO connector__emitted_events(event_id,topic,provider,event_type,received_at,payload_json,published_at)
 SELECT 'old-' || n,'provider:event:google.gmail_new_message','google','gmail_new_message',n,'{}',nullif(n,0) FROM ids`);
  expect((await send()).status).toBe(200);
  const rows = history();
  expect(rows).toHaveLength(501);
  expect(rows).toContainEqual(expect.objectContaining({ event_id: "old-0", published_at: null }));
  expect(rows).not.toContainEqual(expect.objectContaining({ event_id: "old-1" }));
});
