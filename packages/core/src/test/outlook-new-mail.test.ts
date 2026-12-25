// Outlook's new mail, from the gateway's request to the event that routines hear. What it
// shares with Gmail is in gmail-new-mail.test.ts.

import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { sql } from "drizzle-orm";
import { newMailOf } from "../concierge/new-mail.js";
import { type OldMailWatch, takeOverMailWatch } from "../db/repositories/old-mail-watches.js";
import { settings, watchState } from "../db/schema.js";
import { mailWorld, ME, pass, RELAY, settle } from "./mail-world.js";

rs.mock("../instance/instance-identity.js", () => ({ cloudBearer: async () => "instance" }));

const TOPIC = "provider:event:outlook.new_message";
const BOX = "0003bffd";
const HEADER = "x-rome-microsoft-signature";
const SECRET = "s".repeat(64);
const GATEWAY = "https://microsoft.gateway.test";
const NOTIFY = `${GATEWAY}/microsoft/notify`;
const DELTA = "/v1.0/me/mailFolders/inbox/messages/delta";
const KEPT = { subscriptionId: "sub-1", clientState: "v1.state", notificationUrl: NOTIFY };

const open: (() => void)[] = [];
beforeEach(() => {
  rs.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
});
afterEach(() => {
  for (const close of open.splice(0)) close();
  rs.useRealTimers();
});

function rome() {
  const graph = { mails: [] as string[], hook: null as { url: string; secret: string } | null };
  const world = mailWorld({
    kind: "microsoft",
    service: "outlook",
    topic: TOPIC,
    scopes: ["Mail.Read"],
    gateway: GATEWAY,
    answer: ({ method, url, body }) => {
      if (url.origin === GATEWAY) {
        graph.hook =
          method === "DELETE"
            ? null
            : { url: String(body?.depositUrl), secret: String(body?.depositSecret) };
        return Response.json({
          mailboxId: BOX.toUpperCase(),
          emailAddress: "Mei@Example.com",
          notificationUrl: NOTIFY,
          lifecycleNotificationUrl: `${GATEWAY}/microsoft/lifecycle`,
          clientState: "v1.state",
        });
      }
      if (method === "POST") return Response.json({ id: "sub-1" }, { status: 201 });
      if (method === "PATCH") return Response.json({ id: "sub-1" });
      if (url.pathname !== DELTA) return Response.json({}, { status: 500 });
      const from = Number(url.searchParams.get("$deltatoken") ?? 0);
      return Response.json({
        value: graph.mails
          .slice(from)
          .map((id) => ({ id, receivedDateTime: new Date().toISOString() })),
        "@odata.deltaLink": `https://graph.microsoft.com${DELTA}?$deltatoken=${graph.mails.length}`,
      });
    },
  });
  open.push(world.close);
  return { ...world, graph };
}

it("tells each new mail once, and renews the subscription when Microsoft asks for it", async () => {
  const s = rome();
  const booted = await s.boot();
  await booted.start();
  await booted.connect();
  expect(s.asked()).toEqual([
    "POST microsoft.gateway.test/v1/watch",
    "POST graph.microsoft.com/v1.0/subscriptions",
  ]);
  const hook = { ...s.graph.hook!, header: HEADER };
  expect(hook.url).toBe(`${RELAY}/outlook`);
  s.graph.mails.push("m1");
  expect(await booted.post({ mailboxId: BOX }, hook)).toBe(200);
  expect(await booted.post({ mailboxId: BOX }, hook)).toBe(200);
  expect(s.told).toMatchObject([
    {
      publisher: "connector",
      id: `outlook:${ME}:m1`,
      data: { account: ME, mailboxId: BOX, emailAddress: ME, messageId: "m1" },
    },
  ]);
  s.asked();
  s.graph.mails.push("m2");
  expect(await booted.post({ mailboxId: BOX, resubscribe: true }, hook)).toBe(200);
  expect(s.asked()).toEqual([
    "POST microsoft.gateway.test/v1/watch",
    "PATCH graph.microsoft.com/v1.0/subscriptions/sub-1",
    `GET graph.microsoft.com${DELTA}`,
  ]);
  expect(s.ids()).toEqual(["m1", "m2"]);
});

it("tells of two mailboxes' mail as each one's own, by the id Microsoft gives a mailbox", async () => {
  const WORK = "yu@acme.com";
  // By access token, which is the account's address.
  const boxes: Record<string, { box: string; mails: string[] }> = {
    [ME]: { box: BOX, mails: [] },
    [WORK]: { box: "0009aaaa", mails: [] },
  };
  let hook = { url: "", secret: "" };
  const world = mailWorld({
    kind: "microsoft",
    service: "outlook",
    topic: TOPIC,
    scopes: ["Mail.Read"],
    gateway: GATEWAY,
    answer: ({ method, url, body, token }) => {
      if (url.origin === GATEWAY) {
        const email = String(body?.userToken);
        // It keeps one of each for a Rome, the newest.
        hook = { url: String(body?.depositUrl), secret: String(body?.depositSecret) };
        return Response.json({
          mailboxId: boxes[email].box,
          emailAddress: email,
          notificationUrl: NOTIFY,
          lifecycleNotificationUrl: `${GATEWAY}/microsoft/lifecycle`,
          clientState: "v1.state",
        });
      }
      const { box, mails } = boxes[token!];
      if (method === "POST") return Response.json({ id: `sub-${box}` }, { status: 201 });
      const from = Number(url.searchParams.get("$deltatoken") ?? 0);
      return Response.json({
        value: mails.slice(from).map((id) => ({ id, receivedDateTime: new Date().toISOString() })),
        "@odata.deltaLink": `https://graph.microsoft.com${DELTA}?$deltatoken=${mails.length}`,
      });
    },
  });
  open.push(world.close);
  const booted = await world.boot();
  await booted.start();
  await booted.connect({ token: ME });
  await booted.connect({ email: WORK, token: WORK });
  await pass(61_000);
  world.asked();
  const arrive = (email: string, id: string) => {
    boxes[email].mails.push(id);
    return booted.post({ mailboxId: boxes[email].box }, { ...hook, header: HEADER });
  };
  expect(await arrive(WORK, "w1")).toBe(200);
  // Only the one mailbox is read.
  expect(world.asked()).toEqual([`GET graph.microsoft.com${DELTA}`]);
  expect(await arrive(ME, "m1")).toBe(200);
  expect(world.told.map(({ data }) => [data.account, data.messageId])).toEqual([
    [WORK, "w1"],
    [ME, "m1"],
  ]);
});

it("tells the mail that came while Microsoft was not announcing yet", async () => {
  const s = rome();
  const booted = await s.boot();
  await booted.start();
  await booted.connect();
  s.graph.mails.push("during");
  await pass(61_000);
  expect(s.ids()).toEqual(["during"]);
});

/** Rome after an upgrade from a version that kept `keep` of the connected mailbox. */
async function upgraded(keep: (s: ReturnType<typeof rome>, id: string) => void) {
  const s = rome();
  const old = await s.boot();
  const id = await old.connect();
  await old.stop();
  s.asked();
  keep(s, id);
  // Read before the upgrade, and still in Graph's list after it.
  s.graph.mails.push("read", "while down");
  s.events.publish(TOPIC, { id: `microsoft:${BOX}:read`, publisher: "connector", data: {} });
  await settle();
  s.told.length = 0;
  const booted = await s.boot();
  const [outlook] = booted.held.all();
  takeOverMailWatch(
    s.db,
    "microsoft",
    outlook && { connectionId: outlook.connectionId, subscription: newMailOf(outlook) },
  );
  await booted.start();
  return s;
}
const since = () => new Date(Date.now() - 60 * 60_000).toISOString();

it("reads on after an upgrade with the subscription it had, telling no mail twice", async () => {
  const s = await upgraded(({ db }, connectionId) => {
    const value: OldMailWatch = {
      connectionId,
      mailbox: BOX,
      emailAddress: ME,
      secret: SECRET,
      position: { link: { $deltatoken: "0" }, since: since() },
      subscription: KEPT,
    };
    db.insert(watchState).values({ kind: "microsoft", key: "mailbox", value }).run();
  });
  expect(s.ids()).toEqual(["while down"]);
  expect(s.graph.hook?.url).toBe(`${RELAY}/outlook`);
  expect(s.asked()).toEqual([
    "POST microsoft.gateway.test/v1/watch",
    "PATCH graph.microsoft.com/v1.0/subscriptions/sub-1",
    `GET graph.microsoft.com${DELTA}`,
  ]);
  expect(s.db.select().from(watchState).all()).toMatchObject([{ kind: "rome_cloud" }]);
});

it("takes over what its Connector app kept", async () => {
  const s = await upgraded(({ db }, connectionId) => {
    const watch = { mailboxId: BOX, emailAddress: ME, depositUrl: RELAY, depositSecret: SECRET };
    db.insert(settings)
      .values({ key: "outlookWatches", value: [{ ...watch, ...KEPT }], updatedAt: new Date() })
      .run();
    db.run(
      sql`CREATE TABLE connector__settings (key text PRIMARY KEY NOT NULL, value text NOT NULL)`,
    );
    const link = { round: "delta", state: { $deltatoken: "0" } };
    db.run(
      sql`INSERT INTO connector__settings VALUES ('microsoftDelta', ${JSON.stringify({ [BOX]: { link, since: since(), floor: since(), connectionId } })})`,
    );
  });
  expect(s.ids()).toEqual(["while down"]);
  expect(s.asked()).toContain("PATCH graph.microsoft.com/v1.0/subscriptions/sub-1");
  expect(s.db.select().from(settings).all()).toEqual([]);
});

it("starts from now when the Connector app kept no place", async () => {
  const s = await upgraded(({ db }) => {
    const watch = { mailboxId: BOX, emailAddress: ME, depositUrl: RELAY, depositSecret: SECRET };
    db.insert(settings)
      .values({ key: "outlookWatches", value: [watch], updatedAt: new Date() })
      .run();
  });
  expect(s.ids()).toEqual([]);
});
