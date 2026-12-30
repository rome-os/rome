// Gmail's new mail, from the gateway's request to the event that routines hear.

import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { eq, sql } from "drizzle-orm";
import { type OldMailWatch, takeOverMailWatch } from "../db/repositories/old-mail-watches.js";
import { events as eventsTable, settings, watchState } from "../db/schema.js";
import { mailWorld, ME, pass, RELAY, settle } from "./mail-world.js";

rs.mock("../instance/instance-identity.js", () => ({ cloudBearer: async () => "instance" }));

const HOUR = 60 * 60_000;
const TOPIC = "provider:event:gmail.new_message";
const WATCH = "POST gmail.googleapis.com/gmail/v1/users/me/watch";
const HISTORY = "GET gmail.googleapis.com/gmail/v1/users/me/history";
const RENEW = ["POST google.gateway.test/v1/watch", WATCH];

beforeEach(() => {
  rs.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date"],
    now: new Date("2026-12-23T00:00:00Z"),
  });
});
const open: (() => void)[] = [];
afterEach(() => {
  rs.useRealTimers();
  for (const close of open.splice(0)) close();
});

interface Mail {
  id: string;
  at: number;
  labels?: string[];
}

function rome() {
  const google = {
    mails: [] as Mail[],
    /** The mailbox's newest history id. */
    now: 100,
    oldest: 0,
    perPage: 500,
    /** What the gateway holds for this Rome. */
    hook: null as { url: string; secret: string } | null,
    /** What a call meets in place of its answer. */
    gateway: undefined as (() => Response) | undefined,
    watch: undefined as (() => Response) | undefined,
    history: undefined as (() => Response) | undefined,
  };
  const world = mailWorld({
    kind: "google",
    service: "gmail",
    topic: TOPIC,
    scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
    gateway: "https://google.gateway.test",
    answer: ({ method, url, body }) => {
      const what = url.pathname.split("/").at(-1);
      if (url.host === "google.gateway.test") {
        if (google.gateway) return google.gateway();
        google.hook =
          method === "DELETE"
            ? null
            : { url: String(body?.depositUrl), secret: String(body?.depositSecret) };
        return Response.json({ emailAddress: "Mei@Example.com", topicName: "projects/a/topics/t" });
      }
      if (what === "watch") return google.watch?.() ?? Response.json({ historyId: google.now });
      if (what === "profile")
        return Response.json({ emailAddress: "Mei@Example.com", historyId: String(google.now) });
      if (what !== "history") return Response.json({}, { status: 500 });
      if (google.history) return google.history();
      const start = Number(url.searchParams.get("startHistoryId"));
      if (start < google.oldest) return Response.json({}, { status: 404 });
      const from = Number(url.searchParams.get("pageToken") ?? 0);
      const since = google.mails.filter(({ at }) => at > start);
      const page = since.slice(from, from + google.perPage);
      const next = from + google.perPage;
      return Response.json({
        ...(page.length > 0
          ? {
              history: page.map(({ id, at, labels = ["INBOX"] }) => ({
                id: String(at),
                messagesAdded: [{ message: { id, threadId: `t-${id}`, labelIds: labels } }],
              })),
            }
          : {}),
        historyId: String(google.now),
        ...(next < since.length ? { nextPageToken: String(next) } : {}),
      });
    },
  });
  open.push(world.close);
  return {
    ...world,
    google,
    arrive: (id: string, labels?: string[]) =>
      void google.mails.push({ id, at: ++google.now, ...(labels ? { labels } : {}) }),
  };
}

async function started() {
  const world = rome();
  const booted = await world.boot();
  await booted.start();
  const id = await booted.connect();
  /** What the gateway posts when the mailbox changed. */
  const announce = (over: { secret?: string; url?: string } = {}) =>
    booted.post(
      { emailAddress: ME, historyId: String(world.google.now) },
      { ...world.google.hook!, header: "x-rome-google-signature", ...over },
    );
  return { ...world, ...booted, id, announce };
}

describe("a connected mailbox", () => {
  it("that someone follows is announced from now on, and each mail is told once", async () => {
    const s = rome();
    s.arrive("before");
    const booted = await s.boot();
    await booted.start();
    await booted.connect();
    expect(s.asked()).toEqual(RENEW);
    expect(s.google.hook?.url).toBe(`${RELAY}/gmail`);
    const { secret, url } = s.google.hook!;
    s.arrive("m1");
    s.arrive("sent", ["SENT"]);
    const announce = () =>
      booted.post({ emailAddress: ME }, { url, secret, header: "x-rome-google-signature" });
    expect(await announce()).toBe(200);
    expect(s.asked()).toEqual([HISTORY]);
    expect(await announce()).toBe(200);
    expect(s.told).toMatchObject([
      {
        topic: TOPIC,
        publisher: "connector",
        id: `gmail:${ME}:m1`,
        data: {
          account: ME,
          emailAddress: ME,
          messageId: "m1",
          threadId: "t-m1",
          labelIds: ["INBOX"],
          historyId: "102",
        },
      },
    ]);
  });

  it("takes only what the gateway signed", async () => {
    const { announce, arrive, ids } = await started();
    arrive("m1");
    expect(await announce({ secret: "guessed" })).toBe(400);
    expect(ids()).toEqual([]);
  });

  it("is asked for again until that works", async () => {
    const s = rome();
    s.world.relay = null;
    const booted = await s.boot();
    await booted.start();
    await booted.connect();
    s.google.gateway = () => Response.json({ error: "gateway_unconfigured" }, { status: 503 });
    s.world.relay = RELAY;
    await pass(60_000);
    expect(s.google.hook).toBeNull();
    s.google.gateway = undefined;
    // What the gateway refused is asked for again with the next renewal.
    await pass(6 * HOUR);
    expect(s.google.hook).not.toBeNull();
  });

  it("asks nothing when only its token is renewed or Rome restarts, and renews every six hours", async () => {
    const s = await started();
    // The read that follows the first announcement.
    await pass(60_000);
    expect(s.asked()).toEqual([...RENEW, HISTORY]);
    await s.connect({ id: s.id });
    expect(s.asked()).toEqual([]);
    await s.stop();
    const again = await s.boot();
    await again.start();
    expect(s.asked()).toEqual([]);
    s.arrive("m1");
    await pass(6 * HOUR);
    expect(s.asked()).toEqual([...RENEW, HISTORY]);
    expect(s.ids()).toEqual(["m1"]);
  });

  it("is read every ten minutes while the gateway does not renew it", async () => {
    const s = await started();
    s.google.gateway = () => Response.json({}, { status: 502 });
    s.arrive("m1");
    await pass(6 * HOUR);
    expect(s.ids()).toEqual(["m1"]);
    s.arrive("m2");
    await pass(10 * 60_000);
    expect(s.ids()).toEqual(["m1", "m2"]);
    s.google.gateway = undefined;
    await pass(10 * 60_000);
    s.asked();
    await pass(HOUR);
    expect(s.asked()).toEqual([]);
  });

  it("is read again in a minute when Gmail did not answer, from the same place", async () => {
    const s = await started();
    s.arrive("m1");
    s.google.history = () => Response.json({}, { status: 503 });
    await s.announce();
    expect(s.ids()).toEqual([]);
    s.google.history = undefined;
    await pass(60_000);
    expect(s.ids()).toEqual(["m1"]);
  });

  it("is read page by page to the end", async () => {
    const s = await started();
    s.google.perPage = 2;
    for (const id of ["m1", "m2", "m3"]) s.arrive(id);
    for (let i = 0; i < 5; i++) s.arrive(`sent ${i}`, ["SENT"]);
    s.arrive("m4");
    await s.announce();
    await settle();
    expect(s.ids()).toEqual(["m1", "m2", "m3", "m4"]);
    s.arrive("m5");
    await s.announce();
    expect(s.ids().slice(4)).toEqual(["m5"]);
  });

  it("goes on from now when Gmail keeps no history that old", async () => {
    const s = await started();
    s.arrive("lost");
    s.google.oldest = s.google.now + 1;
    await s.announce();
    s.google.oldest = 0;
    s.arrive("m1");
    await s.announce();
    expect(s.ids()).toEqual(["m1"]);
  });

  it("renews its token when Google refuses it, and then goes on", async () => {
    const s = await started();
    s.arrive("m1");
    s.google.history = () => {
      s.google.history = undefined;
      return Response.json({}, { status: 401 });
    };
    await s.announce();
    await settle();
    expect(s.world.renewals).toBe(1);
    expect(s.ids()).toEqual(["m1"]);
  });

  it("is noted while the sign-in is broken, also over a restart, and read after the reconnect", async () => {
    const s = await started();
    s.google.history = () => Response.json({}, { status: 401 });
    s.world.renews = false;
    await s.announce();
    await settle();
    expect(s.registry.get(s.id).state()).toBe("broken");
    s.asked();
    s.arrive("m1");
    expect(await s.announce()).toBe(200);
    expect(await s.announce({ secret: "guessed" })).toBe(400);
    await s.stop();
    const again = await s.boot();
    await again.start();
    s.arrive("m2");
    expect(
      await again.post(
        { emailAddress: ME },
        { ...s.google.hook!, header: "x-rome-google-signature" },
      ),
    ).toBe(200);
    expect(s.asked()).toEqual([]);

    s.google.history = undefined;
    await again.connect({ id: s.id });
    expect(s.ids()).toEqual(["m1", "m2"]);
  });

  it("is ended at the gateway by a disconnect, and starts from now when connected again", async () => {
    const s = await started();
    s.asked();
    await s.registry.disconnect(s.id);
    expect(s.asked()).toEqual(["DELETE google.gateway.test/v1/watch"]);
    s.arrive("between");
    await s.connect();
    s.arrive("m1");
    await s.announce();
    expect(s.ids()).toEqual(["m1"]);
  });
});

describe("a follow", () => {
  it("of nobody asks nothing, and the first one has the mailbox announced", async () => {
    const s = rome();
    s.world.followed = [];
    const booted = await s.boot();
    await booted.start();
    await booted.connect();
    expect(s.asked()).toEqual([]);
    await booted.follow({ source: "google", target: ME });
    expect(s.asked()).toEqual(RENEW);
    await booted.follow();
    expect(s.asked()).toEqual(["DELETE google.gateway.test/v1/watch"]);
    expect(s.google.hook).toBeNull();
  });

  it("goes on over a restart, with nothing asked of the service", async () => {
    const s = await started();
    await pass(60_000);
    s.asked();
    await s.stop();
    s.arrive("while down");
    const again = await s.boot();
    await again.start();
    expect(s.asked()).toEqual([]);
    await again.post(
      { emailAddress: ME },
      { ...s.google.hook!, header: "x-rome-google-signature" },
    );
    expect(s.ids()).toEqual(["while down"]);
  });

  it("that is being stored keeps the mailbox announced, and one given up does not", async () => {
    const s = rome();
    s.world.followed = [];
    const booted = await s.boot();
    await booted.start();
    await booted.connect();
    const first = await booted.source.listen();
    expect(s.asked()).toEqual(RENEW);
    if (!first.ok) throw new Error(first.error);
    await first.release();
    await settle();
    expect(s.asked()).toEqual(["DELETE google.gateway.test/v1/watch"]);
    const second = await booted.source.listen();
    if (!second.ok) throw new Error(second.error);
    s.asked();
    s.world.followed = [{ source: "google", target: ME }];
    await second.release();
    await settle();
    expect(s.asked()).toEqual([]);
    expect(s.google.hook).not.toBeNull();
  });

  it("is told what is missing", async () => {
    const s = rome();
    s.world.followed = [];
    const booted = await s.boot();
    const { source: none, start, connect } = booted;
    await start();
    expect(await none.listen()).toEqual({
      ok: false,
      error: "Gmail is not connected. Connect it in Settings → Connections.",
    });
    expect(await none.status()).toMatchObject({ status: "not_connected" });
    await connect({ scopes: ["openid"] });
    const { source } = booted;
    expect(await source.status()).toMatchObject({ status: "not_connected" });
    for (const [body, status, error] of [
      [{ error: "no_gmail_access" }, 403, /This Google account has no mailbox/],
      [{ error: "invalid_token" }, 401, /Rome Cloud did not accept this Rome/],
      [{ error: "gateway_unconfigured" }, 503, /has not set up Gmail announcements/],
      [{ error: "invalid_deposit_url" }, 400, /answered 400 \(invalid_deposit_url\)/],
    ] as const) {
      s.google.gateway = () => Response.json(body, { status });
      expect(await source.listen()).toEqual({
        ok: false,
        error: expect.stringMatching(error) as string,
      });
      await settle();
    }
    s.google.gateway = undefined;
    s.google.watch = () => Response.json({}, { status: 403 });
    expect(await source.listen()).toEqual({
      ok: false,
      error: expect.stringMatching(/Google refused to announce this mailbox \(403\)/) as string,
    });
    s.world.relay = null;
    expect(await source.listen()).toEqual({
      ok: false,
      error: expect.stringMatching(/no relay mailbox/) as string,
    });
  });
});

describe("a Rome that watched Gmail before", () => {
  const SECRET = "s".repeat(64);
  /** Connects, then puts back what the version before kept of it. */
  async function before(watched?: (id: string) => OldMailWatch) {
    const s = rome();
    const old = await s.boot();
    const id = await old.connect();
    await old.stop();
    s.asked();
    if (watched)
      s.db
        .insert(watchState)
        .values({ kind: "google", key: "mailbox", value: watched(id) })
        .run();
    const upgrade = async () => {
      const booted = await s.boot();
      const [gmail] = booted.held.all();
      takeOverMailWatch(s.db, "google", gmail);
      await booted.start();
      return booted;
    };
    return {
      ...s,
      id,
      upgrade,
      kept: () => s.db.select().from(watchState).where(eq(watchState.kind, "google")).all(),
    };
  }
  const kept = (connectionId: string, historyId: string) => ({
    connectionId,
    mailbox: ME,
    emailAddress: ME,
    secret: SECRET,
    position: { historyId },
  });

  it("reads on from the same place, and gives the gateway the new URL and secret", async () => {
    const s = await before((id) => kept(id, "100"));
    s.arrive("while down");
    const first = await s.upgrade();
    expect(s.ids()).toEqual(["while down"]);
    expect(s.google.hook?.url).toBe(`${RELAY}/gmail`);
    expect(s.google.hook?.secret).not.toBe(SECRET);
    expect(s.kept()).toEqual([]);
    s.arrive("m2");
    // On its way since before the upgrade.
    expect(
      await first.post(
        { emailAddress: ME },
        { url: `${RELAY}/gmail/${s.id}`, secret: SECRET, header: "x-rome-google-signature" },
      ),
    ).toBe(200);
    await first.post(
      { emailAddress: ME },
      { ...s.google.hook!, header: "x-rome-google-signature" },
    );
    await first.stop();
    await s.upgrade();
    expect(s.ids()).toEqual(["while down", "m2"]);
  });

  it("loses no mail when the gateway cannot be reached during the upgrade", async () => {
    const s = await before((id) => kept(id, "100"));
    s.arrive("m1");
    s.google.gateway = () => Response.json({}, { status: 502 });
    s.google.history = () => Response.json({}, { status: 503 });
    await s.upgrade();
    await pass(5 * 60_000);
    s.google.history = undefined;
    await pass(60_000);
    expect(s.ids()).toEqual(["m1"]);
  });

  it("tells no mail again that it told under the old name", async () => {
    const s = await before((id) => kept(id, "100"));
    s.arrive("m1");
    // The migration has moved the topic already.
    s.events.publish(TOPIC, { id: `google:${ME}:m1`, publisher: "connector", data: {} });
    await settle();
    s.told.length = 0;
    await s.upgrade();
    expect(s.told).toEqual([]);
    expect(s.db.select({ id: eventsTable.eventId }).from(eventsTable).all()).toEqual([
      { id: `gmail:${ME}:m1` },
    ]);
  });

  it("takes over what its Connector app kept, once", async () => {
    const s = await before();
    s.db
      .insert(settings)
      .values({
        key: "gmailWatches",
        value: [{ emailAddress: "Mei@example.com", depositUrl: RELAY, depositSecret: SECRET }],
        updatedAt: new Date(),
      })
      .run();
    s.db.run(
      sql`CREATE TABLE connector__settings (key text PRIMARY KEY NOT NULL, value text NOT NULL)`,
    );
    s.db.run(
      sql`INSERT INTO connector__settings VALUES ('googleHistory', ${JSON.stringify({ [ME]: { historyId: "100", connectionId: s.id } })})`,
    );
    s.arrive("m1");
    const first = await s.upgrade();
    expect(s.ids()).toEqual(["m1"]);
    await first.stop();
    s.asked();
    await s.upgrade();
    expect(s.asked()).toEqual([]);
  });

  it("ends the watch at the gateway when nobody follows the mailbox", async () => {
    const s = await before((id) => kept(id, "100"));
    s.world.followed = [];
    s.arrive("m1");
    await s.upgrade();
    expect(s.asked()).toEqual(["DELETE google.gateway.test/v1/watch"]);
    expect(s.ids()).toEqual([]);
    expect(s.kept()).toEqual([]);
    expect(s.store.syncStateOf(s.id)).toBeNull();
  });

  it("starts from now for another connection than the one watched", async () => {
    const s = await before(() => kept("gone", "1"));
    s.arrive("m1");
    await s.upgrade();
    expect(s.ids()).toEqual([]);
    expect(s.kept()).toEqual([]);
  });
});

describe("a Rome that gave the gateway a URL and a secret for each mailbox", () => {
  const SECRET = "s".repeat(64);
  /** Rome as that version left it, and the gateway with what it was told then. */
  async function before() {
    const s = await started();
    await pass(60_000);
    await s.stop();
    const old = { url: `${RELAY}/gmail/${s.id}`, secret: SECRET };
    const state = s.store.syncStateOf(s.id) as {
      data: { watch: object };
      [field: string]: unknown;
    };
    const kept = {
      ...state,
      data: { secret: SECRET, watch: { ...state.data.watch, url: old.url } },
      url: old.url,
    };
    s.db.delete(watchState).run();
    s.store.putSyncState(s.id, kept);
    s.google.hook = old;
    s.asked();
    const boot = async () => {
      const booted = await s.boot();
      return {
        ...booted,
        /** What the gateway posts, or what it posted while it had `to`. */
        announce: (to = s.google.hook!) =>
          booted.post({ emailAddress: ME }, { ...to, header: "x-rome-google-signature" }),
      };
    };
    return { ...s, old, kept, boot };
  }

  it("tells the gateway the new ones at its first start, and still takes the old", async () => {
    const s = await before();
    s.arrive("while down");
    const first = await s.boot();
    await first.start();
    expect(s.asked()).toEqual([...RENEW, HISTORY]);
    expect(s.google.hook?.url).toBe(`${RELAY}/gmail`);
    expect(s.google.hook?.secret).not.toBe(SECRET);
    s.arrive("m1");
    expect(await first.announce(s.old)).toBe(200);
    s.arrive("m2");
    expect(await first.announce()).toBe(200);
    expect(s.ids()).toEqual(["while down", "m1", "m2"]);
    await first.stop();
    s.asked();
    const second = await s.boot();
    await second.start();
    expect(s.asked()).toEqual([]);
    s.arrive("m3");
    expect(await second.announce(s.old)).toBe(200);
    expect(s.ids()).toEqual(["while down", "m1", "m2", "m3"]);
  });

  it("takes the old while the gateway cannot be told", async () => {
    const s = await before();
    s.google.gateway = () => Response.json({}, { status: 502 });
    const { start, announce } = await s.boot();
    await start();
    s.arrive("m1");
    expect(await announce()).toBe(200);
    expect(s.ids()).toEqual(["m1"]);
    s.google.gateway = undefined;
    await pass(10 * 60_000);
    expect(s.google.hook?.url).toBe(`${RELAY}/gmail`);
  });

  it("takes both when it stopped before it saved that the gateway had been told", async () => {
    const s = await before();
    const first = await s.boot();
    await first.start();
    await first.stop();
    s.store.putSyncState(s.id, s.kept);
    s.google.gateway = () => Response.json({}, { status: 502 });
    s.google.history = () => Response.json({}, { status: 503 });
    const second = await s.boot();
    await second.start();
    s.arrive("m1");
    expect(await second.announce(s.old)).toBe(200);
    expect(await second.announce()).toBe(200);
    s.google.history = undefined;
    await pass(60_000);
    expect(s.ids()).toEqual(["m1"]);
  });
});
