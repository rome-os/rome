// What a calendar sync tells Following. Invented events, no real person's data.

import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import type { FollowItem } from "../concierge/following.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { calendarEditsOf, type RomeEdit, sendCalendarChanges } from "./calendar-changes.js";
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
  let edits: RomeEdit[];
  let refuse: boolean;
  let syncs: number;

  beforeEach(() => {
    testDb = createTestDb();
    repo = new PersonalDataRepository(testDb.db, PERSONAL_DATA_SOURCES);
    told = [];
    edits = [];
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
        editsByRome: async () => edits,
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
    const renamed = { status: "canceled", title: "Canceled: a" };
    expect(await sync([{ id: "a", at: 24, content: renamed }])).toEqual([]);
    expect(await sync([])).toEqual([]);
  });

  it("does not claim a deleted event was canceled", async () => {
    await sync([{ id: "a", at: 24 }]);
    const [item] = await sync([]);
    expect(item.kind).toBe("Event no longer on the calendar");
    expect(item.summary).toContain("a date the phone had not synced before");
  });

  it("leaves out events that are over or have no attendees", async () => {
    const alone = { content: { attendees: undefined } };
    await sync([
      { id: "over", at: -5 },
      { id: "alone", at: 24, ...alone },
    ]);
    expect(
      await sync([
        { id: "over", at: -4 },
        { id: "alone", at: 25, ...alone },
      ]),
    ).toEqual([]);
  });

  it("tells of an event moved to a time that is already over", async () => {
    await sync([{ id: "a", at: 8 }]);
    expect(await sync([{ id: "a", at: -3 }])).toHaveLength(1);
  });

  it("leaves out what Rome changed of an event, and nothing else of it", async () => {
    const daily = [24, 48, 72].map((at) => ({
      id: "r",
      at,
      occurrence: at,
      content: { occurrence: iso(NOW + at * HOUR) },
    }));
    await sync([...daily, { id: "a", at: 24 }, { id: "b", at: 24 }]);
    edits = calendarEditsOf([
      {
        operation: "calendar.update_event",
        // Without an offset, as the phone also takes it.
        arguments: { id: "r", occurrence: "2026-11-18T09:00", start: "2026-11-18T10:00" },
      },
      { operation: "calendar.update_event", args: { id: "a", notes: "Bring the draft" } },
      { operation: "calendar.delete_event", args: { id: "b" } },
      { operation: "calendar.events", args: { id: "a" } },
      null,
    ]);
    const moved = { ...daily[0], at: 25 };
    expect(await sync([moved, daily[1], daily[2], { id: "a", at: 24 }])).toEqual([]);
    const items = await sync([{ ...daily[0], at: 25 }, daily[1]]);
    expect(items.map((item) => [item.title, item.kind])).toEqual(
      expect.arrayContaining([
        ["Event r", "Event no longer on the calendar"],
        ["Event a", "Event no longer on the calendar"],
      ]),
    );
  });

  const update = (args: Record<string, unknown>) =>
    calendarEditsOf([{ operation: "calendar.update_event", args }]);

  it("leaves out an event Rome moved out of the window or into it, not one that is gone", async () => {
    await sync([
      { id: "a", at: 24 },
      { id: "b", at: 24 },
    ]);
    edits = [
      ...update({ id: "a", start: "2027-01-10T09:00" }),
      ...update({ id: "b", start: "2026-11-18T10:00" }),
    ];
    // Rome put b inside the window, so someone else took it off.
    expect((await sync([])).map((item) => item.title)).toEqual(["Event b"]);
    edits = update({ id: "a", start: "2026-11-18T09:00" });
    expect(await sync([{ id: "a", at: 24 }])).toEqual([]);
  });

  it("leaves out a series Rome changed from one occurrence on, under its new id", async () => {
    const weekly = (id: string, hours: number[], title: string): Event[] =>
      hours.map((at) => ({
        id,
        at,
        occurrence: at,
        content: { title, occurrence: iso(NOW + at * HOUR) },
      }));
    const first = { id: "r", occurrence: "2026-11-18T09:00", future: true };
    await sync(weekly("r", [24, 192], "Standup"));
    edits = update({ ...first, title: "Daily sync" });
    expect(await sync(weekly("r2", [24, 192], "Daily sync"))).toEqual([]);
    // Two days earlier and renamed: one more occurrence comes into the window.
    edits = update({ ...first, id: "r2", title: "Sync", start: "2026-11-16T09:00" });
    expect(await sync(weekly("r3", [-24, 144, 312], "Sync"))).toEqual([]);
  });

  it("leaves out a series Rome moved nearer to the next occurrence's old date than to its own", async () => {
    const weekly = (hours: number[]): Event[] =>
      hours.map((at) => ({
        id: "r",
        at,
        occurrence: at,
        content: { occurrence: iso(NOW + at * HOUR) },
      }));
    await sync(weekly([24, 192, 360]));
    edits = update({
      id: "r",
      occurrence: "2026-11-18T09:00",
      future: true,
      start: "2026-11-22T09:00",
    });
    expect(await sync(weekly([120, 288]))).toEqual([]);
  });

  it("tells a series someone else renamed as one change", async () => {
    await sync([{ id: "r", at: 24, occurrence: 24, content: { title: "Standup" } }]);
    const [item, ...rest] = await sync([
      { id: "r2", at: 24, occurrence: 24, content: { title: "Daily sync" } },
    ]);
    expect(rest).toEqual([]);
    expect(item.summary).toContain("title was Standup, now Daily sync");
  });

  it("names the soonest of many changes first", async () => {
    const week = (shift: number) =>
      Array.from({ length: 6 }, (_, i) => ({ id: `w${i}`, at: 168 + i + shift }));
    await sync([...week(0), { id: "today", at: 3 }]);
    const [item] = await sync(week(1));
    expect(item.summary?.split("\n")[1]).toContain("Event today");
  });

  it("says which occurrence is gone when another of the series moved", async () => {
    const at = [24, 48].map((hour) => ({ id: "r", at: hour, occurrence: hour }));
    await sync(at);
    const [item] = await sync([{ ...at[1], at: 50 }]);
    expect(item.kind).toBe("Calendar event changed");
    expect(item.summary).toContain("no longer on the calendar: Wed, Nov 18");
  });

  it("does not take two meetings of one title for one that moved", async () => {
    await sync([{ id: "a", at: 24, content: { title: "1:1", attendees: ["Ana", "Me"] } }]);
    const items = await sync([
      { id: "b", at: 96, content: { title: "1:1", attendees: ["Bo", "Me"] } },
    ]);
    expect(items.map((item) => item.kind).sort()).toEqual([
      "Event no longer on the calendar",
      "New calendar event",
    ]);
  });

  it("does not take a date the window reached for the new date of one gone", async () => {
    const weekly = (weeks: number[]) =>
      weeks.map((week) => ({ id: "r", at: 47 + week * 168, occurrence: 47 + week * 168 }));
    await sync(weekly([0, 1]));
    const [item] = await sync(weekly([1, 2]), { at: NOW + DAY, days: 1 });
    expect(item.kind).toBe("Event no longer on the calendar");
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
      Array.from({ length: 24 }, (_, i) => {
        const at = midnight + (from + i) * 24;
        return { id: "d", at, hours: 24, occurrence: at, tz, content: { allDay: true } };
      });
    await sync(daily(TZ, -9, -7));
    const nextDay = { at: NOW + DAY, days: 1 };
    expect(await sync(daily("America/Denver", -10, -6), nextDay)).toEqual([]);
    expect(told).toEqual([]);
  });

  it("tells nothing of daily all-day events after a flight across the date line", async () => {
    const daily = (tz: string, midnight: number): Event[] =>
      Array.from({ length: 5 }, (_, i) => {
        const at = midnight + (i + 1) * 24;
        return { id: "d", at, hours: 24, occurrence: at, tz, content: { allDay: true } };
      });
    await sync(daily(TZ, -9));
    // Midnight in Tokyo is 17 hours before midnight of the same date in Los Angeles.
    expect(await sync(daily("Asia/Tokyo", -26))).toEqual([]);
  });

  it("gives an all-day event its own dates alone", async () => {
    await sync([]);
    const [item] = await sync([{ id: "d", at: 15, hours: 24, content: { allDay: true } }]);
    expect(item.summary).toMatch(/^new: Wed, Nov 18, 2026, all day/);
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

  it("tells from the older phone at once when sync is turned off on the newer one", async () => {
    await sync([{ id: "a", at: 24 }], { origin: "old", at: NOW });
    await sync([{ id: "a2", at: 24 }], { origin: "new", at: NOW + 60_000 });
    repo.setState("apple_calendar", "new", "paused");
    expect(await sync([{ id: "a", at: 25 }], { origin: "old", at: NOW + 120_000 })).toHaveLength(1);
  });
});
