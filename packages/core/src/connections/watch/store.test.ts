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
  const clock = { at: Date.parse("2026-12-17T08:00:00Z") };
  const refusing: { on: boolean; id?: string } = { on: false };
  const publish: PublishEvent = (event) => {
    if (refusing.on || (refusing.id && event.payload.id === refusing.id))
      throw new Error("bus refused");
    bus.push(event);
  };
  const events = new WatchedEvents(testDb.db, publish, () => new Date(clock.at));
  return { db: testDb.db, bus, clock, refusing, events };
}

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

  it(`keeps the newest ${WATCHED_EVENTS_KEPT} published events, and every one still owed`, () => {
    const { refusing, clock, events } = setup();
    refusing.on = true;
    expect(() => events.deliver(push("owed"))).toThrow();
    refusing.on = false;
    for (let i = 0; i < WATCHED_EVENTS_KEPT + 3; i++) {
      clock.at += 1000;
      events.deliver(push(`e${i}`));
    }
    const kept = events.recent({ limit: 1000 }).map((e) => e.eventId);
    expect(kept).toHaveLength(WATCHED_EVENTS_KEPT + 1);
    expect(kept[0]).toBe(`e${WATCHED_EVENTS_KEPT + 2}`);
    expect(kept).toContain("owed");
    expect(kept).not.toContain("e0");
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

  it(`keeps no more than ${WATCHED_EVENTS_KEPT} published events after publishing what was owed`, () => {
    const { refusing, clock, events } = setup();
    for (let i = 0; i < WATCHED_EVENTS_KEPT; i++) {
      clock.at += 1000;
      events.deliver(push(`e${i}`));
    }
    refusing.on = true;
    clock.at += 1000;
    expect(() => events.deliver(push("owed"))).toThrow();
    refusing.on = false;
    expect(events.publishOwed()).toBe(1);
    const kept = events.recent({ limit: 1000 }).map((e) => e.eventId);
    expect(kept).toHaveLength(WATCHED_EVENTS_KEPT);
    expect(kept[0]).toBe("owed");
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
    expect(
      events.recent({ topic: "provider:event:github.push", limit: 10 }).map((e) => e.eventId),
    ).toEqual(["p2", "p1"]);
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
