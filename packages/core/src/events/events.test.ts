import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { eventDeliveries, events as eventsTable } from "../db/schema.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { Events, EventsError, retryDelayMs, type Answer, type Event } from "./events.js";

const MAIL = "gmail:message:received";
const DAY = 24 * 60 * 60_000;

describe("Events", () => {
  let testDb: TestDb;
  let events: Events;

  beforeEach(() => {
    rs.useFakeTimers({ now: new Date("2026-12-17T00:00:00Z") });
    testDb = createTestDb();
    events = new Events(testDb.db, { random: () => 0.5 });
  });
  afterEach(async () => {
    await events.stop();
    testDb.close();
    rs.useRealTimers();
  });

  const settle = () => rs.advanceTimersByTimeAsync(0);
  const keptRows = () => testDb.db.select().from(eventsTable).all();
  const owedRows = () => testDb.db.select().from(eventDeliveries).all();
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
    orderingKey: mailbox,
    publisher: "gmail",
    data: { mailbox, subject },
  });
  /** Events whose clock the test moves by hand. */
  const withClock = async () => {
    const clock = { now: Date.now() };
    await events.stop();
    events = new Events(testDb.db, { now: () => clock.now, random: () => 0.5 });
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
    expect(heard.map((e) => [e.id, e.publisher, e.orderingKey, e.data])).toEqual([
      ["1", "gmail", "a@x", { mailbox: "a@x", subject: "1" }],
    ]);
    expect(keptRows()).toMatchObject([
      { topic: MAIL, eventId: "1", publisher: "gmail", orderingKey: "a@x" },
    ]);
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
    expect(
      codeOf(() => events.publish(MAIL, { orderingKey: "\0x", publisher: "gmail", data })),
    ).toBe("invalid_event");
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

  it("hands an event to subscriptions and listeners once, and owes a repeat to nobody", async () => {
    const taken: Event[] = [];
    const heard: string[] = [];
    events.subscribe(MAIL, "mail:store").attach(async (e) => {
      taken.push(e);
      return "taken";
    });
    events.listen(MAIL, (e) => {
      heard.push(e.id);
    });
    expect(events.publish(MAIL, mail("1"))).toBe("kept");
    expect(events.publish(MAIL, mail("1"))).toBe("repeat");
    await settle();
    expect(taken.map((e) => [e.id, e.publisher, e.orderingKey, e.data])).toEqual([
      ["1", "gmail", "a@x", { mailbox: "a@x", subject: "1" }],
    ]);
    expect(heard).toEqual(["1"]);
    expect(owedRows()).toEqual([]);
  });

  it("owes events published before a handler is attached", async () => {
    const subscription = events.subscribe(MAIL, "mail:store");
    events.publish(MAIL, mail("1"));
    events.publish(MAIL, mail("2", "b@x"));
    await settle();
    const seen: string[] = [];
    subscription.attach(async (e) => {
      seen.push(e.id);
      return "taken";
    });
    await settle();
    expect(seen.sort()).toEqual(["1", "2"]);
  });

  it("hands data over 256 KB to listeners and owes it to no subscription", async () => {
    const heard: string[] = [];
    events.listen(MAIL, (e) => {
      heard.push(e.id);
    });
    events.subscribe(MAIL, "mail:store").attach(async () => "taken");
    const big = { id: "1", publisher: "gmail", data: { text: "x".repeat(256 * 1024) } };
    expect(events.publish(MAIL, big)).toBe("kept");
    expect(events.publish(MAIL, big)).toBe("repeat");
    await settle();
    expect(heard).toEqual(["1"]);
    expect(owedRows()).toEqual([]);
  });

  it("keeps data while a subscription owes the event, and clears it with the last answer", async () => {
    const subscription = events.subscribe(MAIL, "mail:store");
    events.subscribe(MAIL, "mail:index").attach(async () => "taken");
    events.publish(MAIL, mail("1"));
    await settle();
    expect(keptRows().map((row) => row.data)).toEqual([{ mailbox: "a@x", subject: "1" }]);
    subscription.attach(async () => "rejected");
    await settle();
    expect(owedRows()).toEqual([]);
    expect(keptRows().map((row) => [row.eventId, row.data])).toEqual([["1", {}]]);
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

  it("keeps nothing of a publish whose write fails partway, even when the caller catches it and commits", async () => {
    const heard: string[] = [];
    events.listen(MAIL, (e) => {
      heard.push(e.id);
    });
    events.subscribe(MAIL, "mail:store");
    events.subscribe(MAIL, "mail:broken");
    testDb.db.run(
      sql.raw(
        "CREATE TRIGGER fail_one BEFORE INSERT ON event_deliveries WHEN NEW.subscription = 'mail:broken' BEGIN SELECT RAISE(ABORT, 'disk full'); END",
      ),
    );
    testDb.db.transaction(() => {
      expect(() => events.publish(MAIL, mail("1"))).toThrow("disk full");
    });
    await settle();
    expect(heard).toEqual([]);
    expect(testDb.db.select().from(eventDeliveries).all()).toEqual([]);
    expect(testDb.db.select().from(eventsTable).all()).toEqual([]);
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

  it("counts eight days from the first publish, not from a repeat", async () => {
    const clock = await withClock();
    expect(events.publish(MAIL, mail("1"))).toBe("kept");
    clock.now += 7 * DAY;
    expect(events.publish(MAIL, mail("1"))).toBe("repeat");
    clock.now += 2 * DAY;
    expect(events.publish(MAIL, mail("1"))).toBe("kept");
  });

  it("keeps an id published again after eight days as new, before the hourly prune runs", async () => {
    const clock = await withClock();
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
    const clock = await withClock();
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
    await events.stop();
    await settle();
    expect(heard).toEqual([]);
  });

  it("gives one ordering key's events one at a time, in order, and waits behind one not yet", async () => {
    const seen: string[] = [];
    let first: Answer = "not_yet";
    events.subscribe(MAIL, "mail:store").attach(async (e) => {
      seen.push(e.id);
      if (e.id === "1") return first;
      return "taken";
    });
    events.publish(MAIL, mail("1"));
    events.publish(MAIL, mail("2"));
    events.publish(MAIL, mail("3", "b@x"));
    await settle();
    expect(seen).toEqual(["1", "3"]);
    first = "taken";
    await rs.advanceTimersByTimeAsync(30_000);
    expect(seen).toEqual(["1", "3", "1", "2"]);
  });

  it("backs off after a throw, and retries now on request", async () => {
    let fail = true;
    const seen: string[] = [];
    const subscription = events.subscribe(MAIL, "mail:store");
    subscription.attach(async (e) => {
      seen.push(e.id);
      if (fail) throw new Error("mailbox broken");
      return "taken";
    });
    events.publish(MAIL, mail("1"));
    await settle();
    expect(owedRows()).toMatchObject([{ attempts: 1, lastError: "mailbox broken" }]);
    fail = false;
    subscription.retryNow();
    await settle();
    expect(seen).toEqual(["1", "1"]);
    expect(owedRows()).toEqual([]);
  });

  it("retries now on request made before a handler is attached", async () => {
    const subscription = events.subscribe(MAIL, "mail:store");
    subscription.attach(async () => {
      throw new Error("mailbox broken");
    });
    events.publish(MAIL, mail("1"));
    await settle();
    subscription.detach();
    subscription.retryNow();
    const seen: string[] = [];
    subscription.attach(async (e) => {
      seen.push(e.id);
      return "taken";
    });
    await settle();
    expect(seen).toEqual(["1"]);
  });

  it("owes a rejected event no more", async () => {
    events.subscribe(MAIL, "mail:store").attach(async () => "rejected");
    events.publish(MAIL, mail("1"));
    await settle();
    expect(owedRows()).toEqual([]);
  });

  it("keeps what a detached subscription owes, and gives it to the next handler, also after a restart", async () => {
    const subscription = events.subscribe(MAIL, "mail:store");
    subscription.attach(async () => "taken");
    subscription.detach();
    events.publish(MAIL, mail("1"));
    await settle();
    expect(owedRows()).toHaveLength(1);

    await events.stop();
    events = new Events(testDb.db, { random: () => 0.5 });
    const seen: string[] = [];
    events.subscribe(MAIL, "mail:store").attach(async (e) => {
      seen.push(e.id);
      return "taken";
    });
    await settle();
    expect(seen).toEqual(["1"]);
  });

  it("gives the event to a handler attached while a detached one still ran", async () => {
    let finish: (answer: Answer) => void = () => {};
    const subscription = events.subscribe(MAIL, "mail:store");
    subscription.attach(
      () =>
        new Promise<Answer>((resolve) => {
          finish = resolve;
        }),
    );
    events.publish(MAIL, mail("1"));
    await settle();
    subscription.detach();
    const seen: string[] = [];
    subscription.attach(async (e) => {
      seen.push(e.id);
      return "taken";
    });
    finish("taken");
    await settle();
    expect(seen).toEqual(["1"]);
    expect(owedRows()).toEqual([]);
  });

  it("refuses a name on another topic and a second handler; a second subscribe gives the same one", () => {
    const subscription = events.subscribe(MAIL, "mail:store");
    subscription.attach(async () => "taken");
    expect(codeOf(() => events.subscribe("github:pull_request:opened", "mail:store"))).toBe(
      "name_on_other_topic",
    );
    expect(codeOf(() => subscription.attach(async () => "taken"))).toBe("already_attached");
    expect(events.subscribe(MAIL, "mail:store")).toBe(subscription);
  });

  it("gives at most ten events of one subscription to its handler at once", async () => {
    let running = 0;
    let most = 0;
    const done: (() => void)[] = [];
    events.subscribe(MAIL, "mail:store").attach(
      () =>
        new Promise<Answer>((resolve) => {
          running++;
          most = Math.max(most, running);
          done.push(() => {
            running--;
            resolve("taken");
          });
        }),
    );
    for (let i = 0; i < 12; i++) events.publish(MAIL, mail(String(i), `m${i}@x`));
    await settle();
    expect(most).toBe(10);
    while (done.length) {
      done.shift()?.();
      await settle();
    }
    expect(owedRows()).toEqual([]);
  });

  it("a subscription made later owes only what is published after it", async () => {
    events.publish(MAIL, mail("1"));
    const seen: string[] = [];
    events.subscribe(MAIL, "mail:store").attach(async (e) => {
      seen.push(e.id);
      return "taken";
    });
    events.publish(MAIL, mail("2"));
    await settle();
    expect(seen).toEqual(["2"]);
  });

  it("owes an id that comes again after eight days as a second event, while the first is still owed", async () => {
    events.subscribe(MAIL, "mail:store").attach(async () => "not_yet");
    events.publish(MAIL, mail("1"));
    await settle();
    await rs.advanceTimersByTimeAsync(9 * DAY);
    expect(events.publish(MAIL, mail("1"))).toBe("kept");
    expect(owedRows()).toHaveLength(2);
  });

  it("owes a reused id as a new event after the first, each with its own data", async () => {
    const clock = await withClock();
    const subscription = events.subscribe(MAIL, "mail:store");
    events.publish(MAIL, mail("1", "a@x", "first"));
    events.publish(MAIL, mail("2", "a@x", "second"));
    clock.now += 8 * DAY + 10 * 60_000;
    expect(events.publish(MAIL, mail("1", "a@x", "again"))).toBe("kept");
    const subjects: unknown[] = [];
    subscription.attach(async (e) => {
      subjects.push(e.data.subject);
      return "taken";
    });
    await settle();
    expect(subjects).toEqual(["first", "second", "again"]);
  });

  it("never waits more than an hour between tries", () => {
    expect(retryDelayMs(30, () => 1)).toBe(60 * 60_000);
    expect(retryDelayMs(1, () => 0.5)).toBe(30_000);
  });

  it("gives an event again at once when retryNow comes while its handler runs", async () => {
    let finish: (answer: Answer) => void = () => {};
    let calls = 0;
    const subscription = events.subscribe(MAIL, "mail:store");
    subscription.attach(() => {
      calls++;
      return new Promise<Answer>((resolve) => {
        finish = resolve;
      });
    });
    events.publish(MAIL, mail("1"));
    await settle();
    subscription.retryNow();
    finish("not_yet");
    await settle();
    expect(calls).toBe(2);
    finish("taken");
    await settle();
  });

  it("gives a due event a slot freed while other keys back off", async () => {
    const done: (() => void)[] = [];
    const seen: string[] = [];
    events.subscribe(MAIL, "mail:store").attach(
      (e) =>
        new Promise<Answer>((resolve) => {
          seen.push(e.id);
          done.push(() => resolve(e.id.startsWith("slow") ? "not_yet" : "taken"));
        }),
    );
    for (let i = 0; i < 10; i++) events.publish(MAIL, mail(`slow${i}`, `s${i}@x`));
    await settle();
    events.publish(MAIL, mail("due", "d@x"));
    await settle();
    expect(seen).not.toContain("due");
    for (const finish of done.splice(0)) finish();
    await settle();
    expect(seen).toContain("due");
    for (const finish of done.splice(0)) finish();
    await settle();
  });
});
