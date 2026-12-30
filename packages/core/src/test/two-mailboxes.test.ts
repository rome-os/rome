// Two Gmail accounts behind the one URL and secret that Rome Cloud's gateway keeps for a Rome.

import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { eventMeant } from "../connections/connection-layer/event-meant.js";
import { EventBusTriggerProvider } from "../routines/event-bus-trigger-provider.js";
import { nameStoredSources, type ServiceEvents } from "../routines/event-source.js";
import type { Routine, Trigger } from "../routines/types.js";
import { mailWorld, ME, pass, RELAY } from "./mail-world.js";

rs.mock("../instance/instance-identity.js", () => ({ cloudBearer: async () => "instance" }));

const WORK = "yu@acme.com";
const THIRD = "mei@school.example";
const GATEWAY = "https://google.gateway.test";
const TOPIC = "provider:event:gmail.new_message";

let close = () => {};
beforeEach(() => {
  rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  rs.useRealTimers();
  close();
});

/** Rome with both accounts connected. An access token is the account's address. */
async function rome() {
  const mails: Record<string, string[]> = { [ME]: [], [WORK]: [], [THIRD]: [] };
  /** Whose tokens Google refuses. */
  const refused = new Set<string>();
  const gateway = { url: "", secret: "", watched: new Set<string>() };
  const world = mailWorld({
    kind: "google",
    service: "gmail",
    topic: TOPIC,
    scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    gateway: GATEWAY,
    answer: ({ method, url, body, token }) => {
      if (url.origin === GATEWAY) {
        const email = String(body?.userToken ?? body?.emailAddress);
        if (method === "DELETE") gateway.watched.delete(email);
        else {
          // It keeps one of each for a Rome, the newest.
          gateway.url = String(body?.depositUrl);
          gateway.secret = String(body?.depositSecret);
          gateway.watched.add(email);
        }
        return Response.json({ emailAddress: email, topicName: "projects/a/topics/t" });
      }
      if (!token || refused.has(token)) return Response.json({}, { status: 401 });
      if (url.pathname.endsWith("/profile")) return Response.json({ emailAddress: token });
      if (url.pathname.endsWith("/watch"))
        return Response.json({ historyId: mails[token].length + 1 });
      const from = Number(url.searchParams.get("startHistoryId")) - 1;
      return Response.json({
        history: mails[token].slice(from).map((id) => ({
          messagesAdded: [{ message: { id, labelIds: ["INBOX"] } }],
        })),
        historyId: String(mails[token].length + 1),
      });
    },
  });
  close = world.close;
  let now = await world.boot();
  await now.start();
  const me = await now.connect({ token: ME });
  const work = await now.connect({ email: WORK, token: WORK });
  await pass(60_000);
  return {
    ...world,
    gateway,
    refused,
    me,
    work,
    now: () => now,
    told: () => world.told.map(({ data }) => `${data.account} ${data.messageId}`),
    /** Turns on a routine for new mail of `account`, and answers the mails it ran on. */
    fired: async (account: string) => {
      const ran: unknown[] = [];
      const routines = new EventBusTriggerProvider(world.events, { update: async () => {} });
      await routines.activate(
        {
          id: account,
          name: "mail",
          enabled: true,
          trigger: { type: "event-bus", eventName: TOPIC, account },
          actionName: "noop",
          args: {},
          createdAt: new Date(),
        },
        async (payload) => void ran.push(payload.messageId),
      );
      return () => ran;
    },
    /** A new mail, and what the gateway posts of it. */
    arrive: (email: string, id: string) => {
      mails[email].push(id);
      return now.post(
        { emailAddress: email },
        { url: gateway.url, secret: gateway.secret, header: "x-rome-google-signature" },
      );
    },
    /** `listens` runs where Rome's routines start. */
    reboot: async (listens?: (rome: typeof now) => Promise<void>) => {
      await now.stop();
      now = await world.boot();
      await listens?.(now);
      await now.start();
    },
  };
}

it("tells of each mailbox's mail as its own account's", async () => {
  const { gateway, arrive, told, asked } = await rome();
  expect(gateway.url).toBe(`${RELAY}/gmail`);
  asked();
  expect(await arrive(ME, "m1")).toBe(200);
  expect(told()).toEqual([`${ME} m1`]);
  // Only the one mailbox is read.
  expect(asked()).toHaveLength(1);
  expect(await arrive(WORK, "w1")).toBe(200);
  expect(told()).toEqual([`${ME} m1`, `${WORK} w1`]);
});

it("fires a routine only on mail of the account it names", async () => {
  const { arrive, fired } = await rome();
  const heard = await fired(WORK);
  await arrive(ME, "m1");
  expect(heard()).toEqual([]);
  await arrive(WORK, "w1");
  await pass(0);
  expect(heard()).toEqual(["w1"]);
});

it("adds the account that a reconnect of a broken one signed in to, beside it", async () => {
  const { arrive, told, world, refused, now, me, work, fired } = await rome();
  const heard = await fired(ME);
  refused.add(ME);
  world.renews = false;
  await arrive(ME, "m1");
  await pass(0);
  const third = await now().connect({ id: me, email: THIRD, token: THIRD });
  await pass(60_000);
  expect(third).not.toBe(me);
  expect(now().registry.get(me).state()).toBe("broken");
  expect(
    now()
      .held.all()
      .map(({ connectionId, account }) => [connectionId, account]),
  ).toEqual([
    [me, ME],
    [work, WORK],
    [third, THIRD],
  ]);
  await arrive(THIRD, "t1");
  expect(told()).toEqual([`${THIRD} t1`]);
  // What names the broken account waits for that one.
  expect(heard()).toEqual([]);
  refused.clear();
  await now().connect({ id: me, token: ME });
  await pass(0);
  expect(heard()).toEqual(["m1"]);
});

it("goes on for one account while the other is broken, over a restart, and after it is gone", async () => {
  const { arrive, told, world, refused, now, me, reboot, gateway } = await rome();
  refused.add(ME);
  world.renews = false;
  await arrive(ME, "m1");
  await pass(0);
  expect(now().registry.get(me).state()).toBe("broken");
  expect(await arrive(ME, "m2")).toBe(200);
  expect(await arrive(WORK, "w1")).toBe(200);
  await reboot();
  expect(await arrive(ME, "m3")).toBe(200);
  expect(await arrive(WORK, "w2")).toBe(200);
  expect(told()).toEqual([`${WORK} w1`, `${WORK} w2`]);

  refused.clear();
  await now().connect({ id: me, token: ME });
  await pass(0);
  expect(told().slice(2)).toEqual([`${ME} m1`, `${ME} m2`, `${ME} m3`]);

  await now().registry.disconnect(me);
  expect([...gateway.watched]).toEqual([WORK]);
  expect(await arrive(ME, "m4")).toBe(400);
  expect(await arrive(WORK, "w3")).toBe(200);
});

it("asks for the mail of the followed mailbox only, and ends none of it at a restart", async () => {
  const { gateway, arrive, told, asked, now, me, reboot } = await rome();
  await now().follow({ source: "google", target: WORK });
  // It was watched, and may be the one until it says otherwise.
  expect([...gateway.watched]).toEqual([ME, WORK]);
  await now().readAddresses();
  expect([...gateway.watched]).toEqual([WORK]);
  // One on its way when the watch ended is held back this long.
  await pass(2 * 60_000);
  expect(await arrive(ME, "m1")).toBe(400);
  expect(await arrive(WORK, "w1")).toBe(200);
  expect(told()).toEqual([`${WORK} w1`]);
  asked();
  await reboot();
  expect(asked()).toEqual([]);
  // A connection that changes is still not followed.
  await now().connect({ id: me, token: ME });
  expect(asked()).toEqual([]);
  expect(await arrive(WORK, "w2")).toBe(200);
  expect(told()).toEqual([`${WORK} w1`, `${WORK} w2`]);
});

it("goes on for a routine from before sources, on a mailbox that nobody follows", async () => {
  const { gateway, arrive, now, events, world, reboot } = await rome();
  const routine: Routine = {
    id: "r",
    name: "mail",
    enabled: true,
    trigger: { type: "event-bus", eventName: TOPIC, account: ME },
    actionName: "noop",
    args: {},
    createdAt: new Date(),
  };
  const stored = {
    findAll: async () => [routine],
    update: async (_id: string, { trigger }: { trigger?: Trigger }) => {
      if (trigger) routine.trigger = trigger;
    },
  };
  const ran: unknown[] = [];
  let routines: EventBusTriggerProvider | undefined;
  const start = () =>
    reboot(async ({ connections, held }) => {
      routines?.stop();
      const service: ServiceEvents = {
        listen: (source, on) => connections.listen(source, on),
        meant: (asked) => eventMeant(held, asked),
      };
      await nameStoredSources(stored, service.meant);
      routines = new EventBusTriggerProvider(events, stored, service);
      await routines.activate(routine, async (payload) => void ran.push(payload.messageId));
    });

  // The older Rome watched every mailbox.
  expect([...gateway.watched]).toEqual([ME, WORK]);
  world.followed = [];
  await start();
  expect([...gateway.watched]).toEqual([ME]);
  await arrive(ME, "m1");
  await start();
  await now().readAddresses();
  expect([...gateway.watched]).toEqual([ME]);
  await arrive(ME, "m2");
  await pass(0);
  expect(ran).toEqual(["m1", "m2"]);
});
