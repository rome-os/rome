// Two Gmail accounts behind the one URL and secret that Rome Cloud's gateway keeps for a Rome.

import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { mailWorld, ME, pass, RELAY } from "./mail-world.js";

rs.mock("../instance/instance-identity.js", () => ({ cloudBearer: async () => "instance" }));

const WORK = "yu@acme.com";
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
  const mails: Record<string, string[]> = { [ME]: [], [WORK]: [] };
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
    /** A new mail, and what the gateway posts of it. */
    arrive: (email: string, id: string) => {
      mails[email].push(id);
      return now.post(
        { emailAddress: email },
        { url: gateway.url, secret: gateway.secret, header: "x-rome-google-signature" },
      );
    },
    reboot: async () => {
      await now.stop();
      now = await world.boot();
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
