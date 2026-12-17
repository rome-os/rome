import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { EventDeliveriesRepository } from "../db/repositories/event-deliveries.js";
import { eventDeliveries } from "../db/schema.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { EventCatalog } from "../event-catalog.js";
import { eventsHandedOn, testEvents } from "../test/events.js";
import { EventService } from "./event-service.js";
import {
  EventDeliveries,
  MAX_DELIVERY_PAYLOAD_BYTES,
  NOT_YET_RETRY_MS,
  type BusEvent,
  type DeliveryAnswer,
  type DeliveryConsumer,
} from "./deliveries.js";

const MAIL = "provider:event:mail.new_message";

const mail = (mailbox: string, id: string, extra: Record<string, unknown> = {}): BusEvent => ({
  name: MAIL,
  source: "connector",
  payload: { mailbox, id, ...extra },
  emittedAt: "2026-12-17T00:00:00.000Z",
});

/** A consumer of mail events, keyed by mailbox, whose answers a test decides. */
function consumer(
  answer: (event: BusEvent) => Promise<DeliveryAnswer> | DeliveryAnswer,
  name = "test:mail",
): DeliveryConsumer & { seen: string[] } {
  const seen: string[] = [];
  return {
    name,
    seen,
    takes: (event) => event.name === MAIL,
    keyOf: (event) => String(event.payload.mailbox),
    idOf: (event) => `${String(event.payload.mailbox)}:${String(event.payload.id)}`,
    handle: async (event) => {
      seen.push(String(event.payload.id));
      return answer(event);
    },
  };
}

describe("EventDeliveries", () => {
  let testDb: TestDb;
  let repo: EventDeliveriesRepository;
  let deliveries: EventDeliveries;

  beforeEach(() => {
    rs.useFakeTimers({ now: new Date("2026-12-17T00:00:00Z") });
    testDb = createTestDb();
    repo = new EventDeliveriesRepository(testDb.db);
    deliveries = new EventDeliveries(repo, { random: () => 0.5 });
  });
  afterEach(() => {
    deliveries.stop();
    testDb.close();
    rs.useRealTimers();
  });

  const rows = () => testDb.db.select().from(eventDeliveries).all();
  const settle = () => rs.advanceTimersByTimeAsync(0);

  it("stores an event for each consumer that takes it, once however often it is published", () => {
    deliveries.register(consumer(() => "taken"));
    deliveries.register({ ...consumer(() => "taken", "test:other"), takes: () => false });
    deliveries.accept(mail("a", "1"));
    deliveries.accept(mail("a", "1"));
    deliveries.accept({ ...mail("a", "2"), name: "something.else" });
    expect(rows().map((r) => [r.consumer, r.eventId, r.deliveryKey])).toEqual([
      ["test:mail", "a:1", "a"],
    ]);
  });

  it("keeps no payload over the limit, and still publishes", () => {
    deliveries.register(consumer(() => "taken"));
    deliveries.accept(mail("a", "1", { body: "x".repeat(MAX_DELIVERY_PAYLOAD_BYTES) }));
    expect(rows()).toEqual([]);
  });

  it("delivers nothing before it starts, then what it owes, and deletes what is taken or rejected", async () => {
    const taker = consumer((event) => (event.payload.id === "2" ? "rejected" : "taken"));
    deliveries.register(taker);
    deliveries.accept(mail("a", "1"));
    deliveries.accept(mail("a", "2"));
    await settle();
    expect(taker.seen).toEqual([]);
    deliveries.start();
    await settle();
    expect(taker.seen).toEqual(["1", "2"]);
    expect(rows()).toEqual([]);
  });

  it("delivers one event of a key at a time, and keys side by side", async () => {
    const release = new Map<string, () => void>();
    let running = 0;
    let most = 0;
    const perKey = new Map<string, number>();
    const slow = consumer(
      (event) =>
        new Promise<DeliveryAnswer>((resolve) => {
          const key = String(event.payload.mailbox);
          perKey.set(key, (perKey.get(key) ?? 0) + 1);
          running++;
          most = Math.max(most, running);
          release.set(`${key}:${String(event.payload.id)}`, () => {
            running--;
            perKey.set(key, (perKey.get(key) ?? 0) - 1);
            resolve("taken");
          });
        }),
    );
    deliveries.register(slow);
    deliveries.start();
    deliveries.accept(mail("a", "1"));
    deliveries.accept(mail("a", "2"));
    deliveries.accept(mail("b", "1"));
    await settle();
    expect(slow.seen).toEqual(["1", "1"]);
    expect(most).toBe(2);
    expect([...perKey.values()].every((n) => n <= 1)).toBe(true);
    release.get("a:1")!();
    await settle();
    expect(slow.seen).toEqual(["1", "1", "2"]);
    release.get("a:2")!();
    release.get("b:1")!();
    await settle();
    expect(rows()).toEqual([]);
  });

  it("tries a failed event again after a growing wait, until it is taken", async () => {
    let failures = 2;
    const flaky = consumer(() => {
      if (failures-- > 0) throw new Error("Gmail answered 503");
      return "taken";
    });
    deliveries.register(flaky);
    deliveries.start();
    deliveries.accept(mail("a", "1"));
    await settle();
    expect(rows()[0]).toMatchObject({ attempts: 1, lastError: "Gmail answered 503" });
    expect(rows()[0]!.nextAttemptAt.getTime() - Date.now()).toBe(30_000);
    await rs.advanceTimersByTimeAsync(30_000);
    expect(rows()[0]).toMatchObject({ attempts: 2 });
    expect(rows()[0]!.nextAttemptAt.getTime() - Date.now()).toBe(60_000);
    await rs.advanceTimersByTimeAsync(60_000);
    expect(flaky.seen).toEqual(["1", "1", "1"]);
    expect(rows()).toEqual([]);
  });

  it("holds a key's events on not yet without counting a failure, until kicked", async () => {
    let ready = false;
    const waiting = consumer(() => (ready ? "taken" : "not_yet"));
    deliveries.register(waiting);
    deliveries.start();
    deliveries.accept(mail("a", "1"));
    deliveries.accept(mail("a", "2"));
    await settle();
    // The second event of the key is not asked while the first waits.
    expect(waiting.seen).toEqual(["1"]);
    expect(rows().map((r) => [r.attempts, r.nextAttemptAt.getTime() - Date.now()])).toEqual([
      [0, NOT_YET_RETRY_MS],
      [0, NOT_YET_RETRY_MS],
    ]);
    ready = true;
    deliveries.kick("test:mail");
    await settle();
    expect(waiting.seen).toEqual(["1", "1", "2"]);
    expect(rows()).toEqual([]);
  });

  it("keeps a key's next event waiting while a slow handler has not answered", async () => {
    let finish: (answer: DeliveryAnswer) => void = () => {};
    const slow = consumer((event) =>
      event.payload.id === "1"
        ? new Promise<DeliveryAnswer>((resolve) => {
            finish = resolve;
          })
        : "taken",
    );
    deliveries.register(slow);
    deliveries.start();
    deliveries.accept(mail("a", "1"));
    deliveries.accept(mail("a", "2"));
    await rs.advanceTimersByTimeAsync(2 * 60 * 60_000);
    expect(slow.seen).toEqual(["1"]);
    finish("taken");
    await settle();
    expect(slow.seen).toEqual(["1", "2"]);
    expect(rows()).toEqual([]);
  });

  it("delivers after a restart what the last run left owed", async () => {
    deliveries.register(consumer(() => new Promise<DeliveryAnswer>(() => {})));
    deliveries.start();
    deliveries.accept(mail("a", "1"));
    await settle();
    deliveries.stop();

    const next = new EventDeliveries(repo);
    const taker = consumer(() => "taken");
    next.register(taker);
    next.start();
    await settle();
    expect(taker.seen).toEqual(["1"]);
    expect(rows()).toEqual([]);
    next.stop();
  });
});

describe("EventService.publish with deliveries", () => {
  it("fails, and Events keeps nothing, when the event cannot be stored", async () => {
    const { events } = testEvents();
    const heard: string[] = [];
    events.listen(MAIL, (event) => void heard.push(event.topic));
    const service = new EventService(events, new EventCatalog(), undefined, {
      accept: () => {
        throw new Error("database is locked");
      },
    });
    await expect(service.publish({ name: MAIL, source: "connector" })).rejects.toThrow(
      "database is locked",
    );
    await eventsHandedOn();
    expect(heard).toEqual([]);
  });

  it("stores the event before Events hands it on", async () => {
    const { events } = testEvents();
    const order: string[] = [];
    events.listen(MAIL, () => void order.push("events"));
    const service = new EventService(events, new EventCatalog(), undefined, {
      accept: () => void order.push("stored"),
    });
    await service.publish({ name: MAIL, source: "connector" });
    await eventsHandedOn();
    expect(order).toEqual(["stored", "events"]);
  });

  it("keeps core mail's rows beside Events' records, and neither counts the other", async () => {
    const testDb = createTestDb();
    const { events } = testEvents(testDb.db);
    const deliveries = new EventDeliveries(new EventDeliveriesRepository(testDb.db));
    const taker = consumer(() => "taken");
    deliveries.register(taker);
    const service = new EventService(events, new EventCatalog(), undefined, deliveries);
    const owed = () =>
      testDb.db
        .select()
        .from(eventDeliveries)
        .all()
        .map((r) => [r.consumer, r.eventId]);

    // Mail owed to core under the id Events is about to see is not a repeat:
    // only a record row (consumer "") is.
    deliveries.accept(mail("a", "1"));
    expect(events.publish(MAIL, { id: "a:1", publisher: "connector", data: {} })).toBe("kept");
    await service.publish({ name: MAIL, source: "connector", payload: { mailbox: "a", id: "1" } });
    expect(events.publish(MAIL, { id: "a:1", publisher: "connector", data: {} })).toBe("repeat");
    expect(owed()).toEqual(
      expect.arrayContaining([
        ["test:mail", "a:1"],
        ["", "a:1"],
      ]),
    );
    expect(owed().filter(([consumer]) => consumer === "test:mail")).toHaveLength(1);

    deliveries.start();
    for (let i = 0; i < 5; i++) await eventsHandedOn();
    expect(taker.seen).toEqual(["1"]);
    expect(owed().filter(([consumer]) => consumer !== "")).toEqual([]);
    deliveries.stop();
    await events.stop();
    testDb.close();
  });
});
