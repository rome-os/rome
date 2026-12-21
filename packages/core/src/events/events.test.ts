import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { events as eventsTable } from "../db/schema.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { Events, EventsError, type Event } from "./events.js";

const MAIL = "gmail:message:received";
const DAY = 24 * 60 * 60_000;

describe("Events", () => {
  let testDb: TestDb;
  let events: Events;

  beforeEach(() => {
    rs.useFakeTimers({ now: new Date("2026-12-17T00:00:00Z") });
    testDb = createTestDb();
    events = new Events(testDb.db);
  });
  afterEach(() => {
    events.stop();
    testDb.close();
    rs.useRealTimers();
  });

  const settle = () => rs.advanceTimersByTimeAsync(0);
  const keptRows = () => testDb.db.select().from(eventsTable).all();
  const codeOf = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return error instanceof EventsError ? error.code : String(error);
    }
    return null;
  };
  const mail = (id: string, mailbox = "a@x", subject = id) => ({
    id,
    publisher: "gmail",
    data: { mailbox, subject },
  });
  /** Events whose clock the test moves by hand. */
  const withClock = () => {
    const clock = { now: Date.now() };
    events.stop();
    events = new Events(testDb.db, { now: () => clock.now });
    return clock;
  };

  it("keeps an event once per id, and hands it to listeners once", async () => {
    const heard: Event[] = [];
    events.listen(MAIL, (e) => {
      heard.push(e);
    });
    expect(events.publish(MAIL, mail("1"))).toBe("kept");
    expect(events.publish(MAIL, mail("1"))).toBe("repeat");
    await settle();
    expect(heard.map((e) => [e.id, e.publisher, e.data])).toEqual([
      ["1", "gmail", { mailbox: "a@x", subject: "1" }],
    ]);
    expect(keptRows()).toMatchObject([{ topic: MAIL, eventId: "1", publisher: "gmail" }]);
  });

  it("keeps long ids intact and distinguishes a changed suffix after restart", () => {
    const prefix = "x".repeat(4095);
    const id = prefix + "a";
    expect(events.publish(MAIL, mail(id))).toBe("kept");
    events.stop();
    events = new Events(testDb.db);
    expect(events.publish(MAIL, mail(id))).toBe("repeat");
    expect(events.publish(MAIL, mail(prefix + "b"))).toBe("kept");
    expect(codeOf(() => events.publish(MAIL, mail(id + "c")))).toBe("invalid_event");
    expect(
      codeOf(() => events.publish(MAIL, { ...mail("other"), publisher: "p".repeat(201) })),
    ).toBe("invalid_event");
    expect(
      keptRows()
        .map((row) => row.eventId)
        .sort(),
    ).toEqual([id, prefix + "b"]);
  });

  it("keeps one id on two topics as two events", () => {
    expect(events.publish(MAIL, mail("1"))).toBe("kept");
    expect(events.publish("outlook:message:received", mail("1"))).toBe("kept");
  });

  it("keeps an event given no id as new each time, and data as JSON writes it", async () => {
    const heard: Event[] = [];
    events.listen(MAIL, (e) => {
      heard.push(e);
    });
    const data = { at: new Date("2026-12-17T00:00:00Z"), gone: undefined };
    expect(events.publish(MAIL, { publisher: "gmail", data })).toBe("kept");
    expect(events.publish(MAIL, { publisher: "gmail", data })).toBe("kept");
    await settle();
    expect(heard).toHaveLength(2);
    expect(heard[0].data).toEqual({ at: "2026-12-17T00:00:00.000Z" });
  });

  it("refuses an empty id or publisher, a key with control characters and a name with control characters", () => {
    const data = { mailbox: "a" };
    expect(codeOf(() => events.publish(MAIL, { id: "", publisher: "gmail", data }))).toBe(
      "invalid_event",
    );
    expect(codeOf(() => events.publish(MAIL, { publisher: "", data }))).toBe("invalid_event");
    expect(codeOf(() => events.publish("a\nb", { publisher: "shop", data }))).toBe("invalid_name");
    expect(codeOf(() => events.listen("a\nb", () => {}))).toBe("invalid_name");
    expect(
      events.publish("Shop Orders/created".repeat(20), {
        publisher: "shop",
        data,
      }),
    ).toBe("kept");
    expect(keptRows()).toHaveLength(1);
  });

  it("keeps no data for an event no subscription owes, and hands the data to listeners", async () => {
    const heard: Event[] = [];
    events.listen(MAIL, (e) => {
      heard.push(e);
    });
    events.publish(MAIL, mail("1"));
    await settle();
    expect(heard.map((e) => e.data)).toEqual([{ mailbox: "a@x", subject: "1" }]);
    expect(keptRows().map((row) => [row.eventId, row.data])).toEqual([["1", {}]]);
  });

  it("hands on an event to a listener removed after its publish, but not to one added after it", async () => {
    const heard: string[] = [];
    const stopFirst = events.listen(MAIL, (e) => {
      heard.push(`first ${e.id}`);
    });
    events.publish(MAIL, mail("1"));
    stopFirst();
    events.listen(MAIL, (e) => {
      heard.push(`second ${e.id}`);
    });
    await settle();
    expect(heard).toEqual(["first 1"]);
  });

  it("hands data over 256 KB to listeners, and still catches its repeat", async () => {
    const heard: Event[] = [];
    events.listen(MAIL, (e) => {
      heard.push(e);
    });
    const text = "x".repeat(256 * 1024);
    const big = { id: "1", publisher: "gmail", data: { text } };
    expect(events.publish(MAIL, big)).toBe("kept");
    expect(events.publish(MAIL, big)).toBe("repeat");
    await settle();
    expect(heard.map((e) => e.data)).toEqual([{ text }]);
    expect(keptRows()).toMatchObject([{ eventId: "1", data: {} }]);
  });

  it("keeps nothing, and hands nothing on, when the caller's transaction rolls back", async () => {
    const heard: string[] = [];
    events.listen(MAIL, (e) => {
      heard.push(e.id);
    });
    expect(() =>
      testDb.db.transaction(() => {
        events.publish(MAIL, mail("1"));
        throw new Error("caller failed");
      }),
    ).toThrow("caller failed");
    await settle();
    expect(heard).toEqual([]);
    expect(keptRows()).toEqual([]);
    expect(events.publish(MAIL, mail("1"))).toBe("kept");
  });

  it("keeps nothing of a publish whose write fails, even when the caller catches it and commits", async () => {
    const heard: string[] = [];
    events.listen(MAIL, (e) => {
      heard.push(e.id);
    });
    testDb.db.run(
      sql.raw(
        "CREATE TRIGGER fail_one BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'disk full'); END",
      ),
    );
    testDb.db.transaction(() => {
      expect(() => events.publish(MAIL, mail("1"))).toThrow("disk full");
    });
    await settle();
    expect(heard).toEqual([]);
    expect(keptRows()).toEqual([]);
    testDb.db.run(sql.raw("DROP TRIGGER fail_one"));
    expect(events.publish(MAIL, mail("1"))).toBe("kept");
  });

  it("hands an event republished after a rollback to a listener once, with the committed data", async () => {
    const heard: string[] = [];
    events.listen(MAIL, (e) => {
      heard.push(String(e.data.subject));
    });
    expect(() =>
      testDb.db.transaction(() => {
        events.publish(MAIL, mail("1", "a@x", "rolled back"));
        throw new Error("caller failed");
      }),
    ).toThrow("caller failed");
    events.publish(MAIL, mail("1", "a@x", "committed"));
    await settle();
    expect(heard).toEqual(["committed"]);
  });

  it("hands on once, with the committed data, when a savepoint rolls back and the retry reuses its seq", async () => {
    const heard: string[] = [];
    events.listen(MAIL, (e) => {
      heard.push(String(e.data.subject));
    });
    testDb.db.transaction((tx) => {
      expect(() =>
        tx.transaction(() => {
          events.publish(MAIL, mail("1", "a@x", "rolled back"));
          throw new Error("step failed");
        }),
      ).toThrow("step failed");
      expect(events.publish(MAIL, mail("1", "a@x", "committed"))).toBe("kept");
    });
    await settle();
    expect(heard).toEqual(["committed"]);
    expect(keptRows()).toMatchObject([{ seq: 1 }]);
  });

  it("hands nothing of a rolled-back publish on when a listener's own publish takes its seq", async () => {
    const heard: string[] = [];
    events.listen("a", () => {
      events.publish("c", { publisher: "test", data: { subject: "Y" } });
    });
    events.listen("b", (e) => {
      heard.push(String(e.data.subject));
    });
    events.listen("c", (e) => {
      heard.push(String(e.data.subject));
    });
    events.publish("a", { publisher: "test", data: {} });
    expect(() =>
      testDb.db.transaction(() => {
        events.publish("b", { publisher: "test", data: { subject: "X rolled back" } });
        throw new Error("caller failed");
      }),
    ).toThrow("caller failed");
    await settle();
    // The listener's publish is handed on by the next flush.
    await rs.advanceTimersByTimeAsync(1);
    expect(heard).toEqual(["Y"]);
  });

  it("hands nothing of a rolled-back publish on when a publish nobody listens to takes its seq", async () => {
    const heard: string[] = [];
    events.listen("b", (e) => {
      heard.push(String(e.data.subject));
    });
    expect(() =>
      testDb.db.transaction(() => {
        events.publish("b", { publisher: "test", data: { subject: "X rolled back" } });
        throw new Error("caller failed");
      }),
    ).toThrow("caller failed");
    events.publish("unheard", { publisher: "test", data: {} });
    await settle();
    expect(heard).toEqual([]);
  });

  it("forgets a topic once its last listener stops", () => {
    const stop = events.listen("a", () => {});
    const listeners = (events as unknown as { listeners: Map<string, Set<unknown>> }).listeners;
    expect(listeners.has("a")).toBe(true);
    stop();
    expect(listeners.has("a")).toBe(false);
  });

  it("survives a listener that throws or rejects with a value that has no string form", async () => {
    const heard: string[] = [];
    events.listen("a", () => {
      throw Object.create(null);
    });
    events.listen("a", async () => {
      throw { toString: 0 };
    });
    events.listen("a", (e) => {
      heard.push(e.topic);
    });
    events.publish("a", { publisher: "test", data: {} });
    await settle();
    await Promise.resolve();
    expect(heard).toEqual(["a"]);
  });

  it("hands on a `__proto__` key in the data as it was published", async () => {
    const heard: unknown[] = [];
    events.listen("a", (e) => {
      heard.push(e.data);
    });
    events.publish("a", {
      publisher: "test",
      data: JSON.parse('{"nested":{"__proto__":"value"}}'),
    });
    await settle();
    expect(JSON.stringify(heard[0])).toBe('{"nested":{"__proto__":"value"}}');
  });

  it("refuses data that is not a JSON object", () => {
    expect(() => events.publish("a", { publisher: "test", data: [] as never })).toThrow(
      EventsError,
    );
    expect(() => events.publish("a", { publisher: "test", data: null as never })).toThrow(
      EventsError,
    );
  });

  it("hands on only after the caller's transaction commits", async () => {
    const heard: string[] = [];
    events.listen(MAIL, (e) => {
      heard.push(e.id);
    });
    testDb.db.transaction(() => {
      events.publish(MAIL, mail("1"));
      expect(heard).toEqual([]);
    });
    await settle();
    expect(heard).toEqual(["1"]);
  });

  it("hands an event only to listeners there when it was published", async () => {
    const heard: string[] = [];
    events.publish(MAIL, mail("1"));
    const stopListening = events.listen(MAIL, (e) => {
      heard.push(e.id);
    });
    events.publish(MAIL, mail("2"));
    await settle();
    stopListening();
    events.publish(MAIL, mail("3"));
    await settle();
    expect(heard).toEqual(["2"]);
  });

  it("hands an event to the other listeners when one throws", async () => {
    const heard: string[] = [];
    events.listen(MAIL, () => {
      throw new Error("listener broken");
    });
    events.listen(MAIL, async () => {
      throw new Error("listener broken");
    });
    events.listen(MAIL, (e) => {
      heard.push(e.id);
    });
    events.publish(MAIL, mail("1"));
    await settle();
    expect(heard).toEqual(["1"]);
  });

  it("counts eight days from the first publish, not from a repeat", () => {
    const clock = withClock();
    expect(events.publish(MAIL, mail("1"))).toBe("kept");
    clock.now += 7 * DAY;
    expect(events.publish(MAIL, mail("1"))).toBe("repeat");
    clock.now += 2 * DAY;
    expect(events.publish(MAIL, mail("1"))).toBe("kept");
  });

  it("keeps an id published again after eight days as new, before the hourly prune runs", async () => {
    const clock = withClock();
    const heard: string[] = [];
    events.listen(MAIL, (e) => {
      heard.push(String(e.data.subject));
    });
    events.publish(MAIL, mail("1", "a@x", "first"));
    await settle();
    clock.now += 8 * DAY + 10 * 60_000;
    expect(events.publish(MAIL, mail("1", "a@x", "again"))).toBe("kept");
    await settle();
    expect(heard).toEqual(["first", "again"]);
  });

  it("deletes events whose eight days are over", async () => {
    events.publish(MAIL, mail("1"));
    await rs.advanceTimersByTimeAsync(4 * DAY);
    events.publish(MAIL, mail("2"));
    await rs.advanceTimersByTimeAsync(5 * DAY);
    expect(keptRows().map((r) => r.eventId)).toEqual(["2"]);
  });

  it("keeps running when a prune fails, and prunes at the next hour", async () => {
    const clock = withClock();
    events.publish(MAIL, mail("1"));
    clock.now += 9 * DAY;
    testDb.db.run(
      sql.raw(
        "CREATE TRIGGER fail_prune BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'database is locked'); END",
      ),
    );
    await rs.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(keptRows()).toHaveLength(1);
    testDb.db.run(sql.raw("DROP TRIGGER fail_prune"));
    await rs.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(keptRows()).toEqual([]);
  });

  it("calls no listener after one calls stop", async () => {
    const heard: string[] = [];
    events.listen(MAIL, (e) => {
      heard.push(`first ${e.id}`);
      events.stop();
    });
    events.listen(MAIL, (e) => {
      heard.push(`second ${e.id}`);
    });
    events.publish(MAIL, mail("1"));
    events.publish(MAIL, mail("2"));
    await settle();
    expect(heard).toEqual(["first 1"]);
  });

  it("hands on every event of a batch larger than one commit check", async () => {
    let heard = 0;
    events.listen(MAIL, () => {
      heard += 1;
    });
    for (let i = 0; i < 1_200; i++) events.publish(MAIL, mail(String(i)));
    await settle();
    expect(heard).toBe(1_200);
  });

  it("hands nothing to listeners once stopped", async () => {
    const heard: string[] = [];
    events.listen(MAIL, (e) => {
      heard.push(e.id);
    });
    events.publish(MAIL, mail("1"));
    events.stop();
    await settle();
    expect(heard).toEqual([]);
  });
});
