import { afterEach, describe, expect, it, rs } from "@rstest/core";
import type { Item, Pull, PullAsk, PullRead, PullWindow } from "../connections/pull.js";
import { Effect } from "effect";
import { settled } from "../connections/actor/messaging-client.js";
import { pullFrom } from "../connections/mail-reader.js";
import { gmailPull } from "../connections/gmail/pull.js";
import { GmailUsage } from "../connections/gmail/usage.js";
import { ConciergeBriefsRepository } from "../db/repositories/concierge-briefs.js";
import { ConciergeFollowItemsRepository } from "../db/repositories/concierge-follow-items.js";
import { createTestDb } from "../test/db.js";
import type { BriefContext } from "./brief.js";
import { type BriefMailDeps, briefMailSettled, readBriefMail, readToldMail } from "./brief-mail.js";
import type { FollowSetting } from "./follow-settings.js";

const NOW = Date.parse("2026-12-15T17:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const context: BriefContext = {
  owner: "guardian",
  slot: "morning",
  localDate: "2026-12-15",
  now: NOW,
  daylightStart: NOW,
};
const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});

const itemOf = (id: string, at = NOW - HOUR): Item => ({
  id,
  version: "1",
  at,
  title: `Subject ${id}`,
  summary: `Summary ${id}`,
  hints: { from: "Ana <ana@x.io>", addressedTo: "direct", labels: [] },
});

/** What a read answers for these mails. */
const readOf = (...items: Item[]): PullRead[] =>
  items.map((item) => ({ id: item.id, version: item.version, state: [], item }));

/** A mailbox that holds `ids`, newest first, as Gmail lists: ids alone, one page each. */
function mailbox(pages: string[][], over: Partial<Pull> = {}) {
  const asks: (PullAsk & PullWindow)[] = [];
  const reads: string[] = [];
  const pull: Pull = {
    address: async () => "me@x.io",
    list: async (ask) => {
      asks.push(ask as PullAsk & PullWindow);
      const page = Number(ask.cursor ?? 0);
      return {
        refs: (pages[page] ?? []).map((id) => ({
          id,
          version: "1",
          state: id.startsWith("archived") ? ["not-in-inbox"] : [],
        })),
        ...(page + 1 < pages.length ? { next: String(page + 1) } : {}),
      };
    },
    read: async (ids) => {
      reads.push(...ids);
      return readOf(...ids.filter((id) => !id.startsWith("deleted")).map((id) => itemOf(id)));
    },
    ...over,
  };
  return { pull, asks, reads };
}

function setup(pulls: Record<string, Pull | null>) {
  const test = createTestDb();
  closes.push(test.close);
  const marks = new ConciergeFollowItemsRepository(test.db);
  const settings = new Map<string, unknown>();
  const follow: { current: FollowSetting | undefined } = {
    current: { now: true, digest: true, preference: null, chat: null },
  };
  const deps: BriefMailDeps = {
    mailboxes: async () =>
      Object.keys(pulls).map((kind) => ({
        connectionId: `c-${kind}`,
        kind,
        label: kind === "google" ? "Gmail" : "Outlook",
        account: "grant@x.io",
        working: pulls[kind] !== null,
      })),
    pull: async (id) => pulls[id.slice(2)] ?? null,
    marks,
    follow: rs.fn(async () => follow.current),
    settings: {
      get: (async (key: string) => settings.get(key) ?? null) as never,
      update: (key, change) => {
        const next = change(settings.get(key) ?? null);
        settings.set(key, next);
        return next;
      },
    },
  };
  const ignore = (eventId: string, owner = "guardian") => {
    marks.receive(owner, eventId, {}, new Date(NOW));
    marks.settle(marks.waiting(10), [], new Date(NOW), new Map([[eventId, "ignore"]]));
  };
  const tell = async (eventId: string, at = NOW) => {
    const briefs = new ConciergeBriefsRepository(test.db);
    const lease = (await briefs.reserve(
      { runKey: eventId, owner: "guardian", slot: "now", localDate: "2026-12-15" },
      new Date(at),
    ))!;
    const items = [{ id: `mail:${eventId}`, fingerprint: "any" }];
    await briefs.stage(lease, items, "main", `m-${eventId}`, new Date(at));
    await briefs.published(lease, "now", new Date(at));
  };
  return { deps, marks, settings, follow, ignore, tell };
}

describe("the mail of a scheduled brief", () => {
  it("lists the inbox, drops what was told or ignored, and reads only the rest", async () => {
    const box = mailbox([["new", "told", "ignored", "digested", "archived-1"], ["deleted-1"]]);
    const s = setup({ google: box.pull });
    s.ignore("google:me@x.io:ignored");
    s.ignore("google:me@x.io:new", "visitor:ann");
    await s.tell("google:me@x.io:told");
    await s.marks.add(
      [
        {
          eventId: "google:me@x.io:digested",
          source: "google",
          kind: "New mail",
          target: "me@x.io",
          decision: "digest",
          reason: "",
          line: "",
        },
      ],
      new Date(NOW),
    );
    await s.marks.settledEvents("guardian", ["google:me@x.io:digested"], new Date(NOW));
    const mail = await readBriefMail(s.deps, context);
    expect(box.reads).toEqual(["new", "deleted-1"]);
    expect(mail.mails).toEqual([
      {
        ...itemOf("new"),
        eventId: "google:me@x.io:new",
        connectionId: "c-google",
        source: "google",
        address: "me@x.io",
      },
    ]);
    expect(mail.gaps).toEqual([]);
  });

  it("reads a mail through Gmail's own pull", async () => {
    const answers: Record<string, unknown> = {
      "/profile": { emailAddress: "Me@x.io" },
      "/messages": { messages: [{ id: "a" }] },
      "/messages/a": {
        id: "a",
        threadId: "t",
        labelIds: ["INBOX"],
        internalDate: String(NOW - HOUR),
        snippet: "The van comes at ten",
        payload: {
          headers: [
            { name: "Subject", value: "Move on Friday" },
            { name: "From", value: "Ana <ana@x.io>" },
          ],
        },
      },
    };
    const gmail = gmailPull({
      usage: new GmailUsage(),
      read: (path, query) => {
        const place = String(query?.q ?? "").startsWith("-in:inbox") ? {} : undefined;
        return Effect.succeed({
          status: 200,
          headers: {},
          data: place ?? answers[path.replace("/gmail/v1/users/me", "")],
        });
      },
    });
    const pull = pullFrom(gmail, settled);
    const mail = await readBriefMail(setup({ google: pull }).deps, context);
    expect(mail.gaps).toEqual([]);
    expect(mail.mails).toMatchObject([
      {
        eventId: "google:me@x.io:a",
        at: NOW - HOUR,
        title: "Move on Friday",
        summary: "The van comes at ten",
      },
    ]);
  });

  it("asks for the follow by the address the mailbox names, not the grant's", async () => {
    const s = setup({ google: mailbox([[]]).pull });
    await readBriefMail(s.deps, context);
    expect(s.deps.follow).toHaveBeenCalledWith("guardian", "google", "me@x.io");
  });

  it("reads nothing of a mailbox that is not in the owner's briefs", async () => {
    const box = mailbox([["new"]]);
    const s = setup({ google: box.pull });
    s.follow.current = undefined;
    expect(await readBriefMail(s.deps, context)).toEqual({
      mails: [],
      told: [],
      gaps: [],
      next: {},
    });
    expect(box.asks).toEqual([]);
  });

  it("takes the content a list carries, without reading it again", async () => {
    const box = mailbox([[]], {
      list: async () => ({ refs: [{ id: "a", version: "1", state: [], item: itemOf("a") }] }),
    });
    const s = setup({ microsoft: box.pull });
    expect((await readBriefMail(s.deps, context)).mails.map((mail) => mail.id)).toEqual(["a"]);
    expect(box.reads).toEqual([]);
  });

  it("starts where the last settled brief stopped, at most 14 days back", async () => {
    const box = mailbox([[]]);
    const s = setup({ google: box.pull });
    const first = await readBriefMail(s.deps, context);
    expect(box.asks.at(-1)).toMatchObject({ since: NOW - DAY - 5 * 60_000, until: NOW });
    // Not settled: the next one starts at the same place.
    await readBriefMail(s.deps, { ...context, now: NOW + HOUR });
    expect(box.asks.at(-1)?.since).toBe(NOW - DAY - 5 * 60_000);
    await briefMailSettled(s.deps, "guardian", first);
    await readBriefMail(s.deps, { ...context, now: NOW + 9 * HOUR });
    expect(box.asks.at(-1)?.since).toBe(NOW - 5 * 60_000);
    await readBriefMail(s.deps, { ...context, now: NOW + 40 * DAY });
    expect(box.asks.at(-1)?.since).toBe(NOW + 26 * DAY - 5 * 60_000);
  });

  it("does not read what was in a mailbox before it was followed", async () => {
    const box = mailbox([["new", "before"]], {
      read: async (ids) =>
        readOf(...ids.map((id) => itemOf(id, id === "before" ? NOW - HOUR - 1 : NOW - HOUR))),
    });
    const s = setup({ google: box.pull });
    // Read by an earlier brief, then unfollowed, and followed again an hour ago.
    const earlier = { ...context, now: NOW - 9 * HOUR };
    await briefMailSettled(s.deps, "guardian", await readBriefMail(s.deps, earlier));
    s.follow.current = { ...s.follow.current!, createdAt: NOW - HOUR };
    const mail = await readBriefMail(s.deps, context);
    expect(box.asks.at(-1)?.since).toBe(NOW - HOUR);
    expect(mail.mails.map(({ id }) => id)).toEqual(["new"]);
  });

  it("leaves out what came in while the mailbox was out of the owner's briefs", async () => {
    const box = mailbox([[]]);
    const s = setup({ google: box.pull });
    const brief = async (now: number) =>
      briefMailSettled(s.deps, "guardian", await readBriefMail(s.deps, { ...context, now }));
    await brief(NOW);
    const on = s.follow.current;
    s.follow.current = undefined;
    await brief(NOW + 9 * HOUR);
    s.follow.current = on;
    await brief(NOW + DAY);
    expect(box.asks).toHaveLength(2);
    expect(box.asks.at(-1)?.since).toBe(NOW + 9 * HOUR - 5 * 60_000);
  });

  it("leaves the new day to the next brief when an evening one is held past midnight", async () => {
    const box = mailbox([[]]);
    const s = setup({ google: box.pull });
    const held = { ...context, slot: "evening" as const, daylightEnd: NOW - HOUR };
    const mail = await readBriefMail(s.deps, held);
    expect(box.asks[0]?.until).toBe(NOW - HOUR);
    expect(mail.next).toEqual({ "c-google": { from: NOW - HOUR, address: "me@x.io" } });
  });

  it("says which mailbox was not read, keeps the others, and starts there again", async () => {
    const google = mailbox([["new"]]);
    const s = setup({
      google: google.pull,
      microsoft: mailbox([[]], { list: async () => Promise.reject(new Error("timed out")) }).pull,
    });
    const mail = await readBriefMail(s.deps, context);
    expect(mail.mails.map((each) => each.id)).toEqual(["new"]);
    expect(mail.gaps).toEqual([
      {
        connectionId: "c-microsoft",
        source: "microsoft",
        label: "Outlook",
        address: "me@x.io",
        since: NOW - DAY,
        why: "unread",
      },
    ]);
    expect(mail.next).toEqual({
      "c-google": { from: NOW, address: "me@x.io" },
      "c-microsoft": { from: NOW - DAY, address: "me@x.io" },
    });
  });

  it("counts a mailbox as unread when only some of its mail could be read", async () => {
    const ids = Array.from({ length: 12 }, (_, index) => `m${index}`);
    let calls = 0;
    const box = mailbox([ids], {
      read: async (part) => {
        if (++calls > 1) throw new Error("HTTP 500");
        return readOf(...part.map((id) => itemOf(id)));
      },
    });
    const mail = await readBriefMail(setup({ google: box.pull }).deps, context);
    expect(mail.mails).toEqual([]);
    expect(mail.gaps).toMatchObject([{ why: "unread" }]);
  });

  it("says that a mailbox needs reconnecting, by the address of its grant", async () => {
    const mail = await readBriefMail(setup({ google: null }).deps, context);
    expect(mail.gaps).toMatchObject([{ label: "Gmail", address: "grant@x.io", why: "reconnect" }]);
    expect(mail.next).toEqual({ "c-google": { from: NOW - DAY, address: "grant@x.io" } });
  });

  it("knows a broken mailbox by the address it was read under, and skips one nobody follows", async () => {
    const pulls: Record<string, Pull | null> = { google: mailbox([[]]).pull };
    const s = setup(pulls);
    s.deps.follow = async (_owner, _source, address) =>
      address === "me@x.io" ? s.follow.current : undefined;
    await briefMailSettled(s.deps, "guardian", await readBriefMail(s.deps, context));
    pulls.google = null;
    const later = { ...context, now: NOW + HOUR };
    expect((await readBriefMail(s.deps, later)).gaps).toMatchObject([
      { address: "me@x.io", since: NOW, why: "reconnect" },
    ]);
    s.settings.clear();
    expect((await readBriefMail(s.deps, later)).gaps).toEqual([]);
  });

  it("never moves a mailbox back, when a held evening brief ends after the morning one", async () => {
    const box = mailbox([[]]);
    const s = setup({ google: box.pull });
    const held = { ...context, slot: "evening" as const, daylightEnd: NOW - HOUR };
    const evening = await readBriefMail(s.deps, held);
    const morning = await readBriefMail(s.deps, context);
    await briefMailSettled(s.deps, "guardian", morning);
    await briefMailSettled(s.deps, "guardian", evening);
    await readBriefMail(s.deps, { ...context, now: NOW + HOUR });
    expect(box.asks.at(-1)?.since).toBe(NOW - 5 * 60_000);
  });

  it("reads at most 100 mails and says that there are more", async () => {
    const box = mailbox([Array.from({ length: 130 }, (_, index) => `m${index}`)]);
    const mail = await readBriefMail(setup({ google: box.pull }).deps, context);
    expect(mail.mails).toHaveLength(100);
    expect(mail.gaps).toMatchObject([{ why: "too-many" }]);
    expect(mail.next).toEqual({ "c-google": { from: NOW, address: "me@x.io" } });
  });

  it("stops a list that does not end, and says that there is more", async () => {
    const box = mailbox(Array.from({ length: 30 }, (_, index) => [`m${index}`]));
    const mail = await readBriefMail(setup({ google: box.pull }).deps, context);
    expect(box.asks).toHaveLength(10);
    expect(mail.gaps).toMatchObject([{ why: "too-many" }]);
  });

  it("reads told mail again as evidence, from its own mailbox and after the given time", async () => {
    const box = mailbox([[]]);
    const s = setup({ google: box.pull });
    await s.tell("google:me@x.io:late");
    await s.tell("google:me@x.io:early", NOW - 3 * DAY);
    await s.tell("github:repo:1");
    const told = await readToldMail(s.deps, "guardian", NOW - DAY);
    expect(told.map((mail) => mail.eventId)).toEqual(["google:me@x.io:late"]);
    expect(box.reads).toEqual(["late"]);
  });
});
