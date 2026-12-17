import { afterEach, describe, expect, it } from "@rstest/core";
import { createTestDb, type TestDb } from "../../test/db.js";
import {
  MAX_EVENT_AGE_MS,
  WATCHED_EVENTS_KEPT,
  WatchedEvents,
  WatchState,
  type PublishEvent,
} from "./store.js";

let testDb: TestDb | undefined;
afterEach(() => {
  testDb?.close();
  testDb = undefined;
});

function setup() {
  testDb = createTestDb();
  const bus: Parameters<PublishEvent>[0][] = [];
  const clock = { at: Date.parse("2026-12-17T08:00:00.750Z") };
  const refusing: { on: boolean; id?: string } = { on: false };
  /** How long each publish takes, on the test clock. */
  const publishing = { takesMs: 0 };
  const publish: PublishEvent = (event) => {
    clock.at += publishing.takesMs;
    if (refusing.on || (refusing.id && event.payload.id === refusing.id))
      throw new Error("bus refused");
    bus.push(event);
  };
  const events = new WatchedEvents(testDb.db, publish, () => new Date(clock.at));
  return { db: testDb.db, bus, clock, refusing, publishing, events };
}

const DAY_MS = 24 * 60 * 60_000;

const push = (id: string) => ({
  eventId: id,
  topic: "provider:event:github.push",
  payload: { ref: "refs/heads/main", id },
});

describe("WatchedEvents", () => {
  it("puts an event on the bus once, however often it is delivered", () => {
    const { bus, events } = setup();
    expect(events.deliver(push("d1"))).toBe("published");
    expect(events.deliver(push("d1"))).toBe("repeat");
    expect(bus).toEqual([
      {
        name: "provider:event:github.push",
        source: "connector",
        payload: { ref: "refs/heads/main", id: "d1" },
      },
    ]);
  });

  it("keeps an event the bus refused, and publishes it when it comes again", () => {
    const { bus, refusing, events } = setup();
    refusing.on = true;
    expect(() => events.deliver(push("d1"))).toThrow("bus refused");
    refusing.on = false;
    expect(events.deliver(push("d1"))).toBe("published");
    expect(bus).toHaveLength(1);
  });

  it("publishes at start what a stopped process recorded but did not publish, within a day", () => {
    const { bus, refusing, clock, events } = setup();
    refusing.on = true;
    expect(() => events.deliver(push("old"))).toThrow();
    clock.at += MAX_EVENT_AGE_MS / 2;
    expect(() => events.deliver(push("new"))).toThrow();
    refusing.on = false;
    clock.at += MAX_EVENT_AGE_MS / 2 + 1;
    expect(events.publishOwed()).toBe(1);
    expect(bus.map((e) => e.payload.id)).toEqual(["new"]);
    expect(events.publishOwed()).toBe(0);
  });

  it(`keeps every event for eight days, then the newest ${WATCHED_EVENTS_KEPT} published ones`, () => {
    const { refusing, clock, events } = setup();
    refusing.on = true;
    expect(() => events.deliver(push("owed"))).toThrow();
    refusing.on = false;
    for (let i = 0; i < WATCHED_EVENTS_KEPT + 3; i++) {
      clock.at += 1000;
      events.deliver(push(`e${i}`));
    }
    expect(events.recent({ limit: 1000 })).toHaveLength(WATCHED_EVENTS_KEPT + 4);
    clock.at += 9 * DAY_MS;
    events.deliver(push("later"));
    const kept = events.recent({ limit: 1000 }).map((e) => e.eventId);
    expect(kept).toHaveLength(WATCHED_EVENTS_KEPT);
    expect(kept[0]).toBe("later");
    expect(kept).not.toContain("owed");
    expect(kept).not.toContain("e3");
  });

  it("never publishes an event first recorded more than a day ago", () => {
    const { bus, refusing, clock, events } = setup();
    refusing.on = true;
    expect(() => events.deliver(push("late"))).toThrow();
    refusing.on = false;
    clock.at += MAX_EVENT_AGE_MS + 1000;
    expect(events.deliver(push("late"))).toBe("expired");
    expect(bus).toEqual([]);
  });

  it("publishes an owed event still short of a day by less than a second", () => {
    const { bus, refusing, clock, events } = setup();
    refusing.on = true;
    expect(() => events.deliver(push("start"))).toThrow();
    expect(() => events.deliver(push("again"))).toThrow();
    refusing.on = false;
    clock.at += DAY_MS - 100;
    expect(events.deliver(push("again"))).toBe("published");
    expect(events.publishOwed()).toBe(1);
    expect(bus.map((e) => e.payload.id)).toEqual(["again", "start"]);
  });

  it("publishes an event exactly a day old, on start as on delivery", () => {
    const { bus, refusing, clock, events } = setup();
    refusing.on = true;
    expect(() => events.deliver(push("at-start"))).toThrow();
    expect(() => events.deliver(push("on-delivery"))).toThrow();
    refusing.on = false;
    clock.at += DAY_MS;
    expect(events.deliver(push("on-delivery"))).toBe("published");
    expect(events.publishOwed()).toBe(1);
    expect(bus.map((e) => e.payload.id)).toEqual(["on-delivery", "at-start"]);
  });

  it("still sees a repeat a week later as expired", () => {
    const { bus, refusing, clock, events } = setup();
    refusing.on = true;
    expect(() => events.deliver(push("late"))).toThrow();
    refusing.on = false;
    clock.at += 7 * MAX_EVENT_AGE_MS;
    // Neither start-up publishing nor another delivery forgets it.
    expect(events.publishOwed()).toBe(0);
    events.deliver(push("other"));
    expect(events.deliver(push("late"))).toBe("expired");
    expect(bus.map((e) => e.payload.id)).toEqual(["other"]);
  });

  it("publishes the rest of what is owed when the bus refuses one", () => {
    const { bus, refusing, events } = setup();
    refusing.on = true;
    for (const id of ["a", "b", "c"]) expect(() => events.deliver(push(id))).toThrow();
    refusing.on = false;
    refusing.id = "a";
    expect(() => events.publishOwed()).toThrow("1 owed watched events not published");
    expect(bus.map((e) => e.payload.id)).toEqual(["b", "c"]);
    refusing.id = undefined;
    expect(events.publishOwed()).toBe(1);
    expect(bus.map((e) => e.payload.id)).toEqual(["b", "c", "a"]);
  });

  it("sees a repeat delivered by a listener while the event is published", () => {
    testDb = createTestDb();
    const seen: string[] = [];
    const answers: string[] = [];
    let events: WatchedEvents;
    const publish: PublishEvent = (event) => {
      seen.push(String(event.payload.id));
      if (seen.length === 1) answers.push(events.deliver(push("same")));
    };
    events = new WatchedEvents(testDb.db, publish);
    expect(events.deliver(push("same"))).toBe("published");
    expect(answers).toEqual(["repeat"]);
    expect(seen).toEqual(["same"]);
  });

  it("forgets old events when read after a quiet week", () => {
    const { refusing, clock, events } = setup();
    refusing.on = true;
    expect(() => events.deliver(push("owed"))).toThrow();
    refusing.on = false;
    for (let i = 0; i < WATCHED_EVENTS_KEPT + 1; i++) events.deliver(push(`e${i}`));
    clock.at += 9 * DAY_MS;
    const kept = events.recent({ limit: 1000 }).map((e) => e.eventId);
    expect(kept).toHaveLength(WATCHED_EVENTS_KEPT);
    expect(kept).not.toContain("owed");
  });

  it("publishes owed events of the same second in the order they came", () => {
    const { bus, refusing, events } = setup();
    refusing.on = true;
    for (const id of ["b", "a", "c"]) expect(() => events.deliver(push(id))).toThrow();
    refusing.on = false;
    events.publishOwed();
    expect(bus.map((e) => e.payload.id)).toEqual(["b", "a", "c"]);
  });

  it("publishes an owed event as it was first recorded", () => {
    const { bus, refusing, events } = setup();
    refusing.on = true;
    expect(() => events.deliver(push("d1"))).toThrow();
    refusing.on = false;
    events.deliver({ ...push("d1"), payload: { changed: true } });
    expect(bus.map((e) => e.payload)).toEqual([{ ref: "refs/heads/main", id: "d1" }]);
  });

  it(`sees a repeat of an owed event published after ${WATCHED_EVENTS_KEPT} newer ones`, () => {
    const { bus, refusing, clock, events } = setup();
    refusing.on = true;
    expect(() => events.deliver(push("a"))).toThrow();
    expect(() => events.deliver(push("b"))).toThrow();
    refusing.on = false;
    for (let i = 0; i < WATCHED_EVENTS_KEPT; i++) {
      clock.at += 1000;
      events.deliver(push(`e${i}`));
    }
    expect(events.deliver(push("a"))).toBe("published");
    expect(events.deliver(push("a"))).toBe("repeat");
    expect(events.publishOwed()).toBe(1);
    expect(events.deliver(push("b"))).toBe("repeat");
    expect(bus.filter((e) => e.payload.id === "a" || e.payload.id === "b")).toHaveLength(2);
  });

  it("does not publish at start an event that turns a day old while others publish", () => {
    const { bus, refusing, clock, publishing, events } = setup();
    refusing.on = true;
    expect(() => events.deliver(push("first"))).toThrow();
    expect(() => events.deliver(push("second"))).toThrow();
    refusing.on = false;
    clock.at += DAY_MS - 1000;
    publishing.takesMs = 2000;
    expect(events.publishOwed()).toBe(1);
    expect(bus.map((e) => e.payload.id)).toEqual(["first"]);
  });

  it("takes only a publisher that publishes before it returns", () => {
    // @ts-expect-error A publisher that answers a promise may still fail after the event is marked published.
    const later: PublishEvent = async () => undefined;
    expect(later).toBeTypeOf("function");
  });

  it("lists the newest events of one topic", () => {
    const { clock, events } = setup();
    events.deliver(push("p1"));
    clock.at += 1000;
    events.deliver({
      eventId: "m1",
      topic: "provider:event:google.gmail_new_message",
      payload: {},
    });
    clock.at += 1000;
    events.deliver(push("p2"));
    const recent = events.recent({ topic: "provider:event:github.push", limit: 10 });
    expect(recent.map((e) => e.eventId)).toEqual(["p2", "p1"]);
    expect(recent[0]?.receivedAt.getTime()).toBe(clock.at);
  });
});

describe("WatchState", () => {
  it("keeps one value per service and item", () => {
    const { db } = setup();
    const state = new WatchState(db);
    expect(state.get("github", "secret")).toBeNull();
    state.set("github", "secret", "a");
    state.set("google", "secret", "b");
    state.set("github", "secret", "c");
    expect(state.get("github", "secret")).toBe("c");
    expect(state.get("google", "secret")).toBe("b");
    state.delete("github", "secret");
    expect(state.get("github", "secret")).toBeNull();
    expect(state.get("google", "secret")).toBe("b");
  });
});
