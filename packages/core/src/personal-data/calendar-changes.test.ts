// What a calendar sync tells Following. Invented events, no real person's data.

import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import type { FollowItem } from "../concierge/following.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { eventIdsChangedBy, sendCalendarChanges } from "./calendar-changes.js";
import type { IngestEnvelope } from "./domain/ingest.js";
import { PersonalDataRepository } from "./repository.js";
import { APPLE_CALENDAR } from "./sources/apple-calendar.js";
import { PERSONAL_DATA_SOURCES } from "./sources/index.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Tuesday 2026-11-17, 09:00 in Los Angeles. */
const NOW = Date.parse("2026-11-17T17:00:00Z");
const MIDNIGHT = Date.parse("2026-11-17T08:00:00Z");
const TZ = "America/Los_Angeles";
const PHONE = "phone";
const iso = (at: number) => new Date(at).toISOString();

interface Event {
  id: string;
  /** Hours from NOW. */
  at: number;
  hours?: number;
  /** A repeating event's original start, hours from NOW. */
  occurrence?: number;
  tz?: string;
  content?: Record<string, unknown>;
}

const point = ({ id, at, hours = 1, occurrence, tz = TZ, content }: Event) => ({
  key: occurrence === undefined ? `events:${id}` : `events:${id}@${iso(NOW + occurrence * HOUR)}`,
  type: "events",
  shape: "entry",
  start: iso(NOW + at * HOUR),
  end: iso(NOW + (at + hours) * HOUR),
  tz,
  content: {
    id,
    title: `Event ${id}`,
    calendar: "Work",
    allDay: false,
    status: "none",
    attendees: ["Ana", "Bo"],
    ...(occurrence === undefined ? {} : { recurring: true }),
    ...content,
  },
});

describe("calendar changes", () => {
  let testDb: TestDb;
  let repo: PersonalDataRepository;
  let told: FollowItem[];
  let byRome: Set<string>;
  let refuse: boolean;
  let syncs: number;

  beforeEach(() => {
    testDb = createTestDb();
    repo = new PersonalDataRepository(testDb.db, PERSONAL_DATA_SOURCES);
    told = [];
    byRome = new Set();
    refuse = false;
    syncs = 0;
  });
  afterEach(() => testDb.close());

  const envelopeOf = (
    events: unknown[],
    { at = NOW, origin = PHONE, days = 0, id = `s${++syncs}`, windows = true } = {},
  ): IngestEnvelope => ({
    version: 1,
    source: "apple_calendar",
    origin: { id: origin },
    batch: { id: `${id}-${windows}` },
    types: [],
    snapshot: {
      id,
      readAt: iso(at),
      ...(windows
        ? {
            windows: [
              {
                type: "events",
                start: iso(MIDNIGHT + (days - 7) * DAY),
                end: iso(MIDNIGHT + (days + 16) * DAY),
              },
            ],
          }
        : {}),
    },
    upserts: events,
    deletes: [],
  });
  const send = (envelope: IngestEnvelope, at = NOW) =>
    sendCalendarChanges(
      {
        personalData: repo,
        following: {
          register: async () => {},
          send: async (source, items) => {
            expect(source).toBe("apple_calendar");
            if (refuse) throw new Error("not kept");
            told.push(...items);
            return items.length;
          },
        },
        changedByRome: async () => byRome,
      },
      APPLE_CALENDAR,
      envelope,
      at,
    );
  /** One sync, as the route runs it. Answers what it told. */
  const sync = async (events: Event[], options: Parameters<typeof envelopeOf>[1] = {}) => {
    // Each sync is read a minute after the last, unless it says when.
    const at = options.at ?? NOW + syncs * 60_000;
    const envelope = envelopeOf(events.map(point), { ...options, at });
    const before = told.length;
    await send(envelope, at);
    repo.ingest(APPLE_CALENDAR, envelope, at);
    return told.slice(before);
  };

  it("tells nothing on the first sync", async () => {
    expect(await sync([{ id: "a", at: 24 }])).toEqual([]);
  });

  it("tells nothing when only the order of the attendees, the notes or a missing status differ", async () => {
    await sync([{ id: "a", at: 24, content: { attendees: ["Ana", "Bo", "Cy"] } }]);
    expect(
      await sync([
        {
          id: "a",
          at: 24,
          content: { attendees: ["Cy", "Ana", "Bo"], notes: "new", status: "confirmed" },
        },
      ]),
    ).toEqual([]);
  });

  it("tells a new event, with when, where and who", async () => {
    await sync([]);
    const [item, ...rest] = await sync([{ id: "a", at: 24, content: { location: "Room 1" } }]);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      kind: "New calendar event",
      title: "Event a",
      addressedTo: "direct",
    });
    expect(item.id).toMatch(/^apple_calendar:change:/);
    expect(item.summary).toMatch(/Wed, Nov 18, 2026, 9:00.+10:00.AM PST/);
    expect(item.summary).toContain("Location: Room 1");
    expect(item.summary).toContain("With: Ana, Bo");
  });

  it("tells a new time and place with the old ones", async () => {
    await sync([{ id: "a", at: 24, content: { location: "Room 1" } }]);
    const [item] = await sync([{ id: "a", at: 26, content: { location: "Room 2" } }]);
    expect(item.kind).toBe("Calendar event changed");
    expect(item.summary).toMatch(/when was .*9:00.*, now .*11:00/);
    expect(item.summary).toContain("location was Room 1, now Room 2");
  });

  it("tells a canceled event once, not again when it leaves the calendar", async () => {
    await sync([{ id: "a", at: 24 }]);
    const [item] = await sync([{ id: "a", at: 24, content: { status: "canceled" } }]);
    expect(item.kind).toBe("Calendar event canceled");
    expect(await sync([])).toEqual([]);
  });

  it("does not claim a deleted event was canceled", async () => {
    await sync([{ id: "a", at: 24 }]);
    const [item] = await sync([]);
    expect(item.kind).toBe("Event no longer on the calendar");
    expect(item.summary).toContain("more than 15 days ahead");
  });

  it("leaves out events that are over, have no attendees or that Rome changed", async () => {
    const alone = { content: { attendees: undefined } };
    await sync([
      { id: "over", at: -5 },
      { id: "alone", at: 24, ...alone },
      { id: "rome", at: 24 },
    ]);
    byRome.add("rome");
    expect(
      await sync([
        { id: "over", at: -4 },
        { id: "alone", at: 25, ...alone },
        { id: "rome", at: 25 },
      ]),
    ).toEqual([]);
  });

  it("tells nothing of an event that only came into the window", async () => {
    await sync([]);
    const nextDay = { at: NOW + DAY, days: 1 };
    expect(await sync([{ id: "a", at: 15 * 24 + 16 }], nextDay)).toEqual([]);
  });

  it("tells one change for a repeating event that moved, though every key is new", async () => {
    const weekly = (shift: number, id = "r") =>
      [24, 192].map((at) => ({ id, at: at + shift, occurrence: at + shift }));
    await sync(weekly(0));
    const moved = await sync(weekly(1));
    expect(moved.map((item) => item.kind)).toEqual(["Calendar event changed"]);
    expect(moved[0].summary).toContain("Repeating event");
    // Edited from one occurrence on, it also gets another id.
    const renamed = weekly(2, "r2").map((e) => ({ ...e, content: { title: "Event r" } }));
    expect((await sync(renamed)).map((item) => item.kind)).toEqual(["Calendar event changed"]);
  });

  it("gives each occurrence its own new date when a series moves past the window's edge", async () => {
    // Wednesdays that move to Mondays: the first Monday is before the window.
    const weekly = (day: number, weeks: number[]) =>
      weeks.map((week) => {
        const at = (day + week * 7) * 24;
        return { id: "r", at, occurrence: at };
      });
    await sync(weekly(1, [-1, 0, 1, 2]));
    const [item, ...rest] = await sync(weekly(-1, [0, 1, 2]));
    expect(rest).toEqual([]);
    expect(item.summary).toMatch(/when was Wed, Nov 25.*, now Mon, Nov 23/);
    expect(item.summary).toMatch(/when was Wed, Dec 2,.*, now Mon, Nov 30/);
  });

  it("tells nothing of daily all-day events when the phone changes zone overnight", async () => {
    const daily = (tz: string, midnight: number, from: number): Event[] =>
      Array.from({ length: 23 }, (_, i) => {
        const at = midnight + (from + i) * 24;
        return { id: "d", at, hours: 23.99, occurrence: at, tz, content: { allDay: true } };
      });
    await sync(daily(TZ, -9, -7));
    const nextDay = { at: NOW + DAY, days: 1 };
    expect(await sync(daily("America/Denver", -10, -6), nextDay)).toEqual([]);
  });

  it("tells what changed while the only phone did not sync for days", async () => {
    await sync([{ id: "a", at: 100 }]);
    expect(await sync([{ id: "a", at: 101 }], { at: NOW + 3 * DAY, days: 3 })).toHaveLength(1);
  });

  it("tells nothing of a snapshot the store does not take, read ahead of Rome's clock", async () => {
    await sync([{ id: "a", at: 100 }]);
    const ahead = envelopeOf([point({ id: "a", at: 101 })], { at: NOW + 2 * DAY });
    await send(ahead);
    expect(told).toEqual([]);
    expect(repo.ingest(APPLE_CALENDAR, ahead, NOW).response.updated).toBe(0);
  });

  it("tells one occurrence taken out of a repeating event as gone", async () => {
    const at = [24, 48, 72].map((hour) => ({ id: "r", at: hour, occurrence: hour }));
    await sync(at);
    const [item, ...rest] = await sync([at[0], at[2]]);
    expect(rest).toEqual([]);
    expect(item.kind).toBe("Event no longer on the calendar");
    expect(item.summary).toContain("Nov 19");
  });

  it("tells nothing when the phone is in another time zone", async () => {
    // An all-day event starts at midnight wherever the phone is.
    const events = (tz: string, midnight: number): Event[] => [
      { id: "timed", at: 24, tz },
      {
        id: "day",
        at: midnight,
        hours: 23.99,
        occurrence: midnight,
        tz,
        content: { allDay: true },
      },
    ];
    await sync(events(TZ, 15));
    expect(await sync(events("America/Denver", 14))).toEqual([]);
  });

  it("tells one item when many events change at once", async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ id: `e${i}`, at: 24 + i }));
    await sync(many);
    const items = await sync([]);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("8 events changed in one sync");
    expect(items[0].summary).toContain("and 3 more events");
  });

  it("names a change the same until its snapshot commits, and anew when it happens again", async () => {
    await sync([{ id: "a", at: 24 }]);
    // Sent, but Rome stopped before it stored the batch: the phone syncs again.
    await send(envelopeOf([point({ id: "a", at: 25 })], { at: NOW + HOUR }));
    await sync([{ id: "a", at: 25 }]);
    await sync([{ id: "a", at: 24 }]);
    await sync([{ id: "a", at: 25 }]);
    const ids = told.map((item) => item.id);
    expect(ids[0]).toBe(ids[1]);
    expect(new Set(ids).size).toBe(3);
  });

  it("refuses the batch when Following could not keep the changes", async () => {
    await sync([{ id: "a", at: 24 }]);
    refuse = true;
    await expect(sync([{ id: "a", at: 25 }])).rejects.toThrow("not kept");
    refuse = false;
    expect(await sync([{ id: "a", at: 25 }])).toHaveLength(1);
  });

  it("tells nothing of a late batch from an older read, or a batch sent again", async () => {
    await sync([{ id: "a", at: 24 }]);
    const latest = envelopeOf([point({ id: "a", at: 25 })], { at: NOW + HOUR });
    repo.ingest(APPLE_CALENDAR, latest, NOW + HOUR);
    await send(latest, NOW + HOUR);
    await send(envelopeOf([point({ id: "a", at: 30 })], { at: NOW + 60_000 }), NOW + HOUR);
    expect(told).toEqual([]);
  });

  it("does not call an event gone while the sync has more batches, or a refused one", async () => {
    await sync([
      { id: "a", at: 24 },
      { id: "b", at: 24 },
    ]);
    const at = NOW + HOUR;
    const first = envelopeOf([point({ id: "a", at: 24 })], { at, id: "split", windows: false });
    await send(first, at);
    repo.ingest(APPLE_CALENDAR, first, at);
    const refused = envelopeOf([{ key: "events:b", type: "events" }], { at, id: "split" });
    await send(refused, at);
    expect(told).toEqual([]);
    const last = envelopeOf([point({ id: "b", at: 24 })], { at, id: "split" });
    await send(last, at);
    expect(told).toEqual([]);
  });

  it("tells from the phone in use alone, the one that began to sync last", async () => {
    await sync([{ id: "a", at: 24 }], { origin: "old", at: NOW });
    await sync([{ id: "a2", at: 24 }], { origin: "new", at: NOW + 60_000 });
    expect(await sync([{ id: "a", at: 25 }], { origin: "old", at: NOW + 120_000 })).toEqual([]);
    expect(await sync([{ id: "a2", at: 25 }], { origin: "new", at: NOW + 180_000 })).toHaveLength(
      1,
    );
    // The new one was put away: the old one is in use again.
    const later = NOW + 3 * DAY;
    expect(await sync([{ id: "a", at: 100 }], { origin: "old", at: later, days: 3 })).toHaveLength(
      1,
    );
  });

  it("reads which events Rome changed from what it ran on a phone", () => {
    expect(
      eventIdsChangedBy([
        { operation: "calendar.update_event", arguments: { id: "a" } },
        { operation: "calendar.delete_event", args: { id: "b" } },
        { operation: "calendar.events", arguments: { id: "c" } },
        null,
      ]),
    ).toEqual(new Set(["a", "b"]));
  });
});
