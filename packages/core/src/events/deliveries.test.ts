import { AsyncLocalStorage } from "node:async_hooks";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { EventDeliveriesRepository } from "../db/repositories/event-deliveries.js";
import { eventDeliveries, events as eventsTable } from "../db/schema.js";
import { createTestDbFile, createTestDb, type TestDb } from "../test/db.js";
import { Events } from "./events.js";
import { retryDelayMs, type DeliveryAnswer } from "./deliveries.js";
import { MailSubscriptions } from "../source-records/mail-subscriptions.js";

function deferred<T>() {
  let resolve!: (answer: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

const topic = "provider:event:google.gmail_new_message";
const wallTime = Date.now;
const day = 86400000;
const settle = () => rs.advanceTimersByTimeAsync(10);

describe("subscriptions", () => {
  let test: TestDb;
  let events: Events;
  beforeEach(() => {
    rs.useFakeTimers({ now: new Date("2026-12-18T00:00:00Z") });
    test = createTestDb();
    events = new Events(test.db);
  });
  afterEach(async () => {
    const done = events.stop();
    await rs.advanceTimersByTimeAsync(30_001);
    await done;
    test.close();
    rs.useRealTimers();
  });
  const publish = (id: string, emailAddress?: string) =>
    events.publish(topic, {
      id,
      publisher: "connector",
      data: { subject: id, ...(emailAddress ? { emailAddress } : {}) },
    });
  const publishOutlook = (id: string) =>
    events.publish("provider:event:microsoft.outlook_new_message", {
      id,
      publisher: "connector",
      data: { mailboxId: "box", emailAddress: "b", messageId: id },
    });
  const owed = () => test.db.select().from(eventDeliveries).all();
  const kept = () => test.db.select().from(eventsTable).all();

  it("never borrows the session that discovers a topic or publishes its mail", async () => {
    rs.useRealTimers();
    try {
      const session = new AsyncLocalStorage<string>();
      const answer = deferred<string | undefined>();
      session.run("discovery", () => {
        events.subscribe(topic, "dynamic").attach(() => {
          answer.resolve(session.getStore());
          return "taken";
        });
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      session.run("publisher", () => publish("1"));
      expect(await answer.promise).toBeUndefined();
    } finally {
      rs.useFakeTimers();
    }
  });

  it("queues a saved mail topic before startup and delivers it once handlers start", async () => {
    const saved = "provider:event:custom.new_mail";
    const mail = new MailSubscriptions(events, [saved]);
    const seen: string[] = [];
    mail.register((event) => {
      seen.push(event.id);
      return "taken";
    });
    events.publish(saved, { id: "early", publisher: "connector", data: {} });
    await settle();
    expect(seen).toEqual([]);
    expect(owed().map((row) => row.subscription)).toEqual([`core:mail:${saved}`]);
    mail.start();
    await settle();
    expect(seen).toEqual(["early"]);
    expect(owed()).toEqual([]);
  });

  it("discovers only outstanding mail topics, once per topic", () => {
    const repo = new EventDeliveriesRepository(test.db);
    events.subscribe(topic, "other");
    publish("before");
    expect(repo.mailTopics()).toEqual([]);
    events.subscribe(topic, `core:mail:${topic}`);
    publish("one");
    publish("two");
    expect(repo.mailTopics()).toEqual([topic]);
  });

  it("updates only future retries, leaving due rows untouched", () => {
    const sub = events.subscribe(topic, "sub");
    publish("one", "a");
    publish("two", "a");
    test.db.run(
      sql.raw(
        "CREATE TRIGGER unchanged BEFORE UPDATE ON event_deliveries WHEN OLD.seq=1 BEGIN SELECT RAISE(ABORT,'already due'); END",
      ),
    );
    test.db.run(
      sql.raw("UPDATE event_deliveries SET next_attempt_at=next_attempt_at+50000 WHERE seq=2"),
    );
    sub.retryNow();
    expect(owed().map((r) => r.nextAttemptAt.getTime())).toEqual([Date.now(), Date.now()]);
  });

  it("retries concurrent answers without blocking on a writer before shutdown", async () => {
    const folder = mkdtempSync(join(tmpdir(), "rome-busy-"));
    const open = createTestDbFile(join(folder, "db.sqlite"));
    const first = open();
    const writer = open();
    const bus = new Events(first.db);
    const gate = deferred<DeliveryAnswer>();
    const handle = rs.fn(() => gate.promise);
    try {
      first.sqlite.pragma("busy_timeout=400");
      bus.subscribe(topic, "sub").attach(handle);
      for (const id of ["1", "2", "3"])
        bus.publish(topic, { id, publisher: "connector", data: {} });
      await settle();
      writer.sqlite.exec("BEGIN IMMEDIATE");
      const start = wallTime();
      gate.resolve("taken");
      await settle();
      const elapsed = wallTime() - start;
      writer.sqlite.exec("ROLLBACK");
      expect(first.sqlite.pragma("busy_timeout", { simple: true })).toBe(400);
      await rs.advanceTimersByTimeAsync(500);
      expect(first.db.select().from(eventDeliveries).all()).toEqual([]);
      expect(handle).toHaveBeenCalledTimes(3);
      expect(elapsed).toBeLessThan(600);
    } finally {
      writer.close();
      const done = bus.stop();
      await rs.advanceTimersByTimeAsync(30001);
      await done;
      first.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it.each([
    "taken",
    "not_yet",
  ] as const)("bounds lock waits for %s while draining and restores the connection timeout", async (answer) => {
    const folder = mkdtempSync(join(tmpdir(), "rome-lock-"));
    const open = createTestDbFile(join(folder, "db.sqlite"));
    const first = open();
    const writer = open();
    const bus = new Events(first.db);
    const gate = deferred<DeliveryAnswer>();
    const clock = rs.spyOn(performance, "now").mockReturnValue(0);
    try {
      first.sqlite.pragma("busy_timeout=1200");
      bus.subscribe(topic, "sub").attach(() => gate.promise);
      bus.publish(topic, { id: "mail", publisher: "connector", data: {} });
      await settle();
      writer.sqlite.exec("BEGIN IMMEDIATE");
      const done = bus.stop();
      clock.mockReturnValue(29_900);
      const start = wallTime();
      gate.resolve(answer);
      await settle();
      const elapsed = wallTime() - start;
      expect(first.sqlite.pragma("busy_timeout", { simple: true })).toBe(1200);
      clock.mockReturnValue(30_001);
      writer.sqlite.exec("ROLLBACK");
      await rs.advanceTimersByTimeAsync(30001);
      await done;
      expect(
        first.db
          .select()
          .from(eventDeliveries)
          .all()
          .map((row) => row.attempts),
      ).toEqual([0]);
      expect(elapsed).toBeLessThan(600);
    } finally {
      clock.mockRestore();
      writer.close();
      first.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("keeps one payload until the last answer and never replays older events", async () => {
    publish("before");
    const a = events.subscribe(topic, "a");
    const b = events.subscribe(topic, "b");
    expect(events.subscribe(topic, "a")).toBe(a);
    expect(() => events.subscribe("other", "a")).toThrow();
    publish("1");
    expect(publish("1")).toBe("repeat");
    expect(owed().map((row) => row.seq)).toEqual([2, 2]);
    a.attach(() => "taken");
    expect(() => a.attach(() => "taken")).toThrow();
    await settle();
    expect(owed()).toHaveLength(1);
    expect(kept()[1]?.data).toEqual({ subject: "1" });
    b.attach(() => "rejected");
    await settle();
    expect(owed()).toHaveLength(0);
    expect(kept()[1]?.data).toEqual({});
    expect(publish("1")).toBe("repeat");
  });

  it("rolls back all writes when one subscription fails, even inside a caller that commits", async () => {
    events.subscribe(topic, "a");
    events.subscribe(topic, "b");
    const seen: string[] = [];
    events.listen(topic, (e) => {
      seen.push(e.id);
    });
    test.db.run(
      sql.raw(
        "CREATE TRIGGER fail BEFORE INSERT ON event_deliveries WHEN NEW.subscription='b' BEGIN SELECT RAISE(ABORT,'failed'); END",
      ),
    );
    test.db.transaction(() => {
      expect(() => publish("mail")).toThrow();
    });
    expect(kept()).toHaveLength(0);
    expect(owed()).toHaveLength(0);
    test.db.run(sql.raw("DROP TRIGGER fail"));
    expect(publish("mail")).toBe("kept");
    await settle();
    expect(seen).toEqual(["mail"]);
  });

  it("never delivers a rolled-back publish, even when its seq is reused", async () => {
    const seen: string[] = [];
    events.subscribe(topic, "sub").attach((e) => {
      seen.push(e.id);
      return "taken";
    });
    expect(() =>
      test.db.transaction(() => {
        publish("lost");
        throw new Error("cancel");
      }),
    ).toThrow();
    publish("kept");
    expect(seen).toEqual([]);
    await settle();
    expect(seen).toEqual(["kept"]);
  });

  it("hands oversized data only to listeners", async () => {
    events.subscribe(topic, "sub");
    const listener = rs.fn();
    events.listen(topic, listener);
    events.publish(topic, { publisher: "app", data: { s: "a".repeat(256 * 1024) } });
    await settle();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(owed()).toHaveLength(0);
    expect(kept()[0]?.data).toEqual({});
  });

  it("lets later mail in the same mailbox proceed during a failed read", async () => {
    const sub = events.subscribe(topic, "sub");
    const seen: string[] = [];
    sub.attach((e) => {
      seen.push(e.id);
      if (seen.length === 1) throw new Error("offline");
      return "taken";
    });
    publish("1", "a");
    publish("2", "a");
    publish("3", "b");
    await settle();
    expect(seen).toEqual(["1", "2", "3"]);
    expect(owed()[0]?.attempts).toBe(1);
    await rs.advanceTimersByTimeAsync(37_000);
    expect(seen).toEqual(["1", "2", "3", "1"]);
    expect(retryDelayMs(2, () => 0.5)).toBe(60_000);
    expect(retryDelayMs(20, () => 1)).toBe(3600000);
  });

  it("lets Outlook run while Gmail is busy and urgent Gmail pass a failed read", async () => {
    const mail = new MailSubscriptions(events, []);
    const gate = deferred<DeliveryAnswer>();
    const seen: string[] = [];
    mail.register(async (e) => {
      seen.push(e.id);
      if (e.id === "old") {
        await gate.promise;
        throw new Error("message unavailable");
      }
      return "taken" as const;
    });
    mail.start();
    publish("old", "A");
    publish("urgent", "a");
    publishOutlook("other");
    await settle();
    expect(seen).toEqual(["old", "other"]);
    gate.resolve("taken");
    await settle();
    expect(seen).toEqual(["old", "other", "urgent"]);
    expect(owed().map((row) => row.seq)).toEqual([1]);
  });

  it("keeps Outlook independent through continuous Gmail publishes", async () => {
    const mail = new MailSubscriptions(events, []);
    const gate = deferred<DeliveryAnswer>();
    const seen: string[] = [];
    mail.register((event) => {
      seen.push(event.id);
      return gate.promise;
    });
    mail.start();
    for (let i = 0; i < 129; i++) publish(String(i), "a");
    publishOutlook("other");
    for (let i = 0; i < 24; i++) {
      publish("new-" + i, "a");
      await rs.advanceTimersByTimeAsync(1);
    }
    expect(seen).toEqual(["0", "other"]);
    const done = events.stop();
    gate.resolve("taken");
    await done;
  });

  it("takes the next due row when a serial reader frees up during a burst", async () => {
    const mail = new MailSubscriptions(events, []);
    const seen: string[] = [];
    mail.register((event) => {
      seen.push(event.id);
      return "taken";
    });
    mail.start();
    for (let i = 0; i < 10; i++) {
      for (let j = 0; j < 80; j++) publish(String(i * 80 + j), "a");
      await rs.advanceTimersByTimeAsync(1);
    }
    expect(seen).toContain("1");
  });

  it("fetches each pending message once for a slow serial reader", async () => {
    const lookup = rs.spyOn(EventDeliveriesRepository.prototype, "event");
    const pages = rs.spyOn(EventDeliveriesRepository.prototype, "pending");
    try {
      const mail = new MailSubscriptions(events, []);
      mail.register(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return "taken" as const;
      });
      mail.start();
      for (let i = 0; i < 70; i++) publish(String(i), "a");
      publishOutlook("other");
      await rs.advanceTimersByTimeAsync(1000);
      expect(owed()).toEqual([]);
      expect(lookup.mock.calls.length).toBe(71);
      const fetched = pages.mock.results.reduce(
        (sum, result) => sum + (result.type === "return" ? result.value.length : 0),
        0,
      );
      expect(fetched).toBe(71);
    } finally {
      pages.mockRestore();
      lookup.mockRestore();
    }
  });

  it("ignores reconciliation while draining both waiting and active mail", async () => {
    const gate = deferred<DeliveryAnswer>();
    const sub = events.subscribe(topic, "sub");
    sub.attach((event) => (event.id === "first" ? "not_yet" : gate.promise));
    publish("first");
    await settle();
    const deadline = owed()[0].nextAttemptAt;
    publish("second");
    await settle();
    const done = events.stop();
    sub.retryNow();
    gate.resolve("not_yet");
    await done;
    expect(owed()[0].nextAttemptAt).toEqual(deadline);
    expect(owed()[1].nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("rejects a publish during drain before recording its id", async () => {
    const gate = deferred<DeliveryAnswer>();
    events.subscribe(topic, "sub").attach(() => gate.promise);
    publish("first");
    await settle();
    const done = events.stop();
    expect(() => publish("late")).toThrow("Events stopped");
    gate.resolve("taken");
    await done;
    events = new Events(test.db);
    expect(publish("late")).toBe("kept");
  });

  it("reads only one payload per available provider even with a large backlog", async () => {
    const lookup = rs.spyOn(EventDeliveriesRepository.prototype, "event");
    try {
      const mail = new MailSubscriptions(events, []);
      const gate = deferred<DeliveryAnswer>();
      const seen = new Set<string>();
      mail.register((e) => {
        seen.add(e.id);
        return e.id === "0" ? gate.promise : "taken";
      });
      mail.start();
      for (let i = 0; i < 800; i++) publish(String(i), i % 2 ? "old-address" : "new-address");
      publishOutlook("other");
      await rs.advanceTimersByTimeAsync(30);
      expect([...seen]).toEqual(["0", "other"]);
      expect(lookup).toHaveBeenCalledTimes(2);
      gate.resolve("taken");
      await rs.advanceTimersByTimeAsync(1500);
      expect(seen.size).toBe(801);
      expect(lookup).toHaveBeenCalledTimes(801);
      expect(owed()).toEqual([]);
    } finally {
      lookup.mockRestore();
    }
  });

  it("leaves the entire waiting Gmail backlog untouched when shutdown starts", async () => {
    const mail = new MailSubscriptions(events, []);
    const gate = deferred<DeliveryAnswer>();
    const seen: string[] = [];
    mail.register((event) => {
      seen.push(event.id);
      return gate.promise;
    });
    mail.start();
    for (let i = 0; i < 65; i++) publish(String(i), "a");
    publishOutlook("other");
    await settle();
    expect(seen).toEqual(["0", "other"]);
    const untouched = owed().slice(1, 65);
    const done = events.stop();
    gate.resolve("taken");
    await done;
    expect(owed()).toEqual(untouched);
  });

  it("isolates an unreadable payload to that row and retries it", async () => {
    const seen: string[] = [];
    const sub = events.subscribe(topic, "sub");
    sub.attach(
      (e) => {
        seen.push(e.id);
        return "taken";
      },
      { serial: true },
    );
    publish("bad");
    publish("good");
    test.db.run(sql`UPDATE events SET data='{' WHERE seq=1`);
    await settle();
    expect(seen).toEqual(["good"]);
    expect(owed()).toMatchObject([{ seq: 1, attempts: 1, lastError: expect.any(String) }]);
    expect(owed()[0].nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    test.db.run(sql`UPDATE events SET data='{}' WHERE seq=1`);
    sub.retryNow();
    await settle();
    expect(seen).toEqual(["good", "bad"]);
    expect(owed()).toEqual([]);
  });

  it("serializes custom mail without an explicit mailbox", async () => {
    const custom = "provider:event:custom.new_mail";
    const mail = new MailSubscriptions(events, [custom]);
    const gate = deferred<DeliveryAnswer>();
    const handle = rs.fn(() => gate.promise);
    mail.register(handle);
    mail.start();
    events.publish(custom, { id: "a", publisher: "connector", data: {} });
    events.publish(custom, { id: "b", publisher: "connector", data: { emailAddress: "  " } });
    await settle();
    expect(handle).toHaveBeenCalledTimes(1);
    gate.resolve("taken");
    await settle();
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it("shares a custom mailbox pause across payloads with and without addresses", async () => {
    const custom = "provider:event:custom.new_mail";
    const mail = new MailSubscriptions(events, [custom]);
    const seen: string[] = [];
    mail.register((e) => {
      seen.push(e.id);
      return "not_yet";
    });
    mail.start();
    events.publish(custom, {
      id: "1",
      publisher: "custom",
      data: { mailboxId: "box", emailAddress: "a@example.org" },
    });
    events.publish(custom, { id: "2", publisher: "custom", data: { mailboxId: "box" } });
    await settle();
    expect(seen).toEqual(["1"]);
    expect(owed()).toHaveLength(2);
  });

  it("shares an Outlook read and disconnect pause across old and new payloads", async () => {
    const mail = new MailSubscriptions(events, []);
    const gate = deferred<DeliveryAnswer>();
    const seen: string[] = [];
    mail.register((event) => {
      seen.push(event.id);
      return gate.promise;
    });
    mail.start();
    const outlook = "provider:event:microsoft.outlook_new_message";
    events.publish(outlook, {
      publisher: "connector",
      id: "new",
      data: { mailboxId: "box", emailAddress: "Alice@example.org", messageId: "new" },
    });
    events.publish(outlook, {
      publisher: "connector",
      id: "old",
      data: { emailAddress: "alice@example.org", messageId: "old" },
    });
    events.publish(outlook, {
      publisher: "connector",
      id: "ambiguous",
      data: { mailboxId: "box", messageId: "ambiguous" },
    });
    await settle();
    expect(seen).toEqual(["new"]);
    gate.resolve("not_yet");
    await settle();
    expect(seen).toEqual(["new"]);
    expect(owed()).toHaveLength(2);
  });

  it("ignores a disconnect answer from before a reconnect", async () => {
    const mail = new MailSubscriptions(events, []);
    const gate = deferred<DeliveryAnswer>();
    let calls = 0;
    mail.register(() => (++calls === 1 ? gate.promise : "taken"));
    mail.start();
    publish("first", "a");
    await settle();
    mail.retryNow();
    gate.resolve("not_yet");
    await settle();
    expect(calls).toBe(2);
    expect(owed()).toEqual([]);
  });

  it("pauses a disconnected provider until a connection change", async () => {
    const mail = new MailSubscriptions(events, []);
    let offline = true;
    const seen: string[] = [];
    mail.register((e) => {
      seen.push(e.id);
      return offline && e.data.emailAddress === "a" ? "not_yet" : "taken";
    });
    mail.start();
    publish("1", "a");
    publish("2", "a");
    publishOutlook("3");
    await settle();
    expect(seen).toEqual(["1", "3"]);
    expect(owed()).toHaveLength(2);
    offline = false;
    mail.retryNow();
    await settle();
    expect(owed()).toHaveLength(0);
    expect(seen.slice(2).sort()).toEqual(["1", "2"]);
  });

  it("limits work to ten concurrent calls", async () => {
    let calls = 0;
    const gate = deferred<void>();
    events.subscribe(topic, "sub").attach(async () => {
      calls++;
      await gate.promise;
      return "taken" as const;
    });
    for (let i = 0; i < 12; i++) publish(String(i));
    await settle();
    expect(calls).toBe(10);
    gate.resolve();
    await settle();
    expect(calls).toBe(12);
    expect(owed()).toHaveLength(0);
  });

  it("keeps the serial slot until a detached read finishes", async () => {
    const sub = events.subscribe(topic, "sub");
    const gate = deferred<DeliveryAnswer>();
    const detach = sub.attach(() => gate.promise, { serial: true });
    publish("first");
    await settle();
    detach();
    const seen: string[] = [];
    sub.attach(
      (e) => {
        seen.push(e.id);
        return "taken";
      },
      { serial: true },
    );
    publish("second");
    await settle();
    expect(seen).toEqual([]);
    gate.resolve("taken");
    await settle();
    expect(seen).toEqual(["first", "second"]);
    expect(owed()).toEqual([]);
  });

  it("honors retryNow during a call and ignores a detached answer until the old call returns", async () => {
    const sub = events.subscribe(topic, "sub");
    const gate = deferred<DeliveryAnswer>();
    const detach = sub.attach(() => gate.promise);
    publish("1", "a");
    publish("2", "a");
    await settle();
    detach();
    const seen: string[] = [];
    sub.attach((e) => {
      seen.push(e.id);
      if (seen.length === 1) {
        sub.retryNow();
        return "not_yet";
      }
      return "taken";
    });
    await settle();
    expect(seen).toEqual([]);
    gate.resolve("taken");
    await settle();
    expect(seen).toEqual(["1", "2", "1"]);
  });

  it("keeps the stored retry deadline without holding newer mail across a restart", async () => {
    const mail = new MailSubscriptions(events, []);
    mail.register(() => "not_yet");
    mail.start();
    publish("failed", "a");
    await settle();
    const due = owed()[0]!.nextAttemptAt.getTime();
    await events.stop();
    events = new Events(test.db);
    const next = new MailSubscriptions(events, []);
    const seen: string[] = [];
    next.register((event) => {
      seen.push(event.id);
      return "taken";
    });
    next.start();
    publish("later", "a");
    publish("independent", "b");
    await rs.advanceTimersByTimeAsync(due - Date.now() - 1);
    expect(seen).toEqual(["later", "independent"]);
    await settle();
    expect(seen).toEqual(["later", "independent", "failed"]);
    expect(owed()).toEqual([]);
  });

  it("resumes old mail across restart and expiry even after its id was reused", async () => {
    const mail = new MailSubscriptions(events, []);
    publish("same", "a");
    mail.register(() => "not_yet");
    mail.start();
    await settle();
    expect(owed()[0]?.attempts).toBe(1);
    await events.stop();
    rs.setSystemTime(Date.now() + 9 * day);
    events = new Events(test.db);
    expect(() => events.subscribe("other", `core:mail:${topic}`)).toThrow();
    const next = new MailSubscriptions(events, []);
    expect(publish("same", "a")).toBe("kept");
    expect(kept()).toHaveLength(2);
    const seen: string[] = [];
    next.register((e) => {
      seen.push(e.id);
      return "taken";
    });
    next.retryNow();
    next.start();
    await settle();
    expect(seen).toEqual(["same", "same"]);
    expect(owed()).toHaveLength(0);
  });

  it("persists backoff when a handler throws a value with no string form", async () => {
    const seen: string[] = [];
    events.subscribe(topic, "sub").attach((e) => {
      seen.push(e.id);
      if (e.id === "broken") throw Object.create(null);
      return "taken";
    });
    publish("broken", "a");
    await settle();
    publish("other", "b");
    await settle();
    expect(seen).toEqual(["broken", "other"]);
    expect(owed()[0]?.attempts).toBe(1);
    expect(owed()[0]?.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });

  it.each([
    "taken",
    "not_yet",
  ] as const)("ignores a late %s before the shutdown timer runs", async (answer) => {
    const gate = deferred<DeliveryAnswer>();
    events.subscribe(topic, "sub").attach(() => gate.promise);
    publish("1");
    await settle();
    const clock = rs.spyOn(performance, "now").mockReturnValue(100);
    try {
      const done = events.stop();
      clock.mockReturnValue(30_101);
      gate.resolve(answer);
      await done;
      expect(owed().map((row) => row.attempts)).toEqual([0]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    "taken",
    "not_yet",
  ] as const)("retries the %s write during shutdown without calling the handler twice", async (answer) => {
    const gate = deferred<DeliveryAnswer>();
    const handle = rs.fn(() => gate.promise);
    events.subscribe(topic, "sub").attach(handle);
    publish("mail");
    await settle();
    const operation = answer === "taken" ? "DELETE" : "UPDATE";
    test.db.run(
      sql.raw(
        `CREATE TRIGGER busy BEFORE ${operation} ON event_deliveries BEGIN SELECT RAISE(ABORT,'busy'); END`,
      ),
    );
    const done = events.stop();
    gate.resolve(answer);
    await settle();
    expect(owed().map((row) => row.attempts)).toEqual([0]);
    test.db.run(sql.raw("DROP TRIGGER busy"));
    await rs.advanceTimersByTimeAsync(1000);
    await done;
    expect(handle).toHaveBeenCalledTimes(1);
    expect(owed().map((row) => row.attempts)).toEqual(answer === "taken" ? [] : [1]);
  });

  it("commits ready answers together without waiting for a slower handler", async () => {
    const slow = deferred<DeliveryAnswer>();
    events.subscribe(topic, "sub").attach(({ id }) => (id === "slow" ? slow.promise : "taken"));
    publish("first");
    publish("slow");
    publish("third");
    const writes = rs.spyOn(test.db, "transaction");
    await settle();
    expect(writes).toHaveBeenCalledTimes(1);
    expect(owed().map((row) => row.seq)).toEqual([2]);
    expect(kept().map((row) => row.data)).toEqual([{}, { subject: "slow" }, {}]);
    slow.resolve("taken");
    await settle();
    expect(writes).toHaveBeenCalledTimes(2);
    expect(owed()).toEqual([]);
  });

  it("warns once per overdue event when the handler detaches before a batch commits", async () => {
    const sub = events.subscribe(topic, "sub");
    publish("first");
    publish("second");
    rs.setSystemTime(Date.now() + 2 * day);
    const warnings = rs.spyOn(console, "warn");
    const received: string[] = [];
    try {
      const detach = sub.attach(({ id }) => {
        if (id === "second") {
          queueMicrotask(() => {
            detach();
            sub.attach((event) => {
              received.push(event.id);
              return "taken";
            });
          });
        }
        return "taken";
      });
      await settle();
      expect(received).toEqual(["first", "second"]);
      expect(owed()).toEqual([]);
      expect(
        warnings.mock.calls.filter(([line]) => String(line).includes("event owed for over a day")),
      ).toHaveLength(2);
    } finally {
      warnings.mockRestore();
    }
  });

  it("rolls back the batch and retries writes separately without repeating handlers", async () => {
    const handle = rs.fn(() => "taken" as const);
    events.subscribe(topic, "sub").attach(handle);
    publish("one");
    publish("two");
    test.db.run(
      sql.raw(
        "CREATE TRIGGER fail_second BEFORE DELETE ON event_deliveries WHEN OLD.seq=2 BEGIN SELECT RAISE(ABORT,'busy'); END",
      ),
    );
    await settle();
    expect(owed()).toHaveLength(2);
    expect(kept().map((row) => row.data)).toEqual([{ subject: "one" }, { subject: "two" }]);
    await rs.advanceTimersByTimeAsync(100);
    expect(owed().map((row) => row.seq)).toEqual([2]);
    test.db.run(sql.raw("DROP TRIGGER fail_second"));
    await rs.advanceTimersByTimeAsync(200);
    expect(owed()).toEqual([]);
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it("keeps failed answer writes in flight across wakes and abandons them on detach", async () => {
    const sub = events.subscribe(topic, "sub");
    const seen: string[] = [];
    const detach = sub.attach((e) => {
      seen.push(e.id);
      return "taken";
    });
    test.db.run(
      sql.raw(
        "CREATE TRIGGER busy BEFORE DELETE ON event_deliveries WHEN OLD.seq=1 BEGIN SELECT RAISE(ABORT,'busy'); END",
      ),
    );
    publish("1", "a");
    await settle();
    publish("2", "b");
    await settle();
    expect(seen).toEqual(["1", "2"]);
    detach();
    test.db.run(sql.raw("DROP TRIGGER busy"));
    await rs.advanceTimersByTimeAsync(1000);
    expect(owed().map((row) => row.seq)).toEqual([1]);
  });

  it("keeps an in-flight answer during shutdown and leaves the next event owed", async () => {
    const gate = deferred<DeliveryAnswer>();
    const mail = new MailSubscriptions(events, []);
    const handle = rs.fn(() => gate.promise);
    mail.register(handle);
    mail.start();
    publish("1", "a");
    publish("2", "a");
    await settle();
    const done = events.stop();
    gate.resolve("taken");
    await done;
    expect(handle).toHaveBeenCalledTimes(1);
    expect(owed().map((row) => row.seq)).toEqual([2]);
  });

  it("waits for a final answer but discards one after thirty seconds", async () => {
    const gate = deferred<DeliveryAnswer>();
    events.subscribe(topic, "sub").attach(() => gate.promise);
    publish("1");
    await settle();
    const done = events.stop();
    await rs.advanceTimersByTimeAsync(30001);
    await done;
    gate.resolve("taken");
    await settle();
    expect(owed()).toHaveLength(1);
  });
});

const migration = (name: string) =>
  readFileSync(new URL(`../../drizzle/system/${name}.sql`, import.meta.url), "utf8");

function makeLegacyQueue(db: Database.Database) {
  db.exec(migration("0174_fixed_boom_boom").split("-- Mail is collected")[0]!);
  db.exec(migration("0176_events"));
}

it.each([
  ["missing delivery", "DELETE FROM __new_event_deliveries WHERE seq = NEW.seq"],
  ["wrong payload", "UPDATE events SET data = '{}' WHERE seq = NEW.seq"],
  ["lost error", "UPDATE __new_event_deliveries SET last_error = NULL WHERE seq = NEW.seq"],
])("rolls back the queue upgrade on a %s", (_fault, damage) => {
  const db = new Database(":memory:");
  try {
    makeLegacyQueue(db);
    db.exec(`INSERT INTO events VALUES(1,'old','id','source',NULL,'{}',1);
      INSERT INTO event_deliveries VALUES
        ('core:mail','a','mail','connector','{"id":"a"}','unknown','box',0,123,NULL,123),
        ('core:mail','b','mail','connector','{"id":"b"}','unknown','box',2,999,'offline',124);`);
    const snapshot = () => ({
      queue: db.prepare("SELECT * FROM event_deliveries ORDER BY event_id").all(),
      events: db.prepare("SELECT * FROM events ORDER BY seq").all(),
      schema: db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all(),
      sequence: db.prepare("SELECT * FROM sqlite_sequence").all(),
    });
    const before = snapshot();
    const upgrade = db.transaction(() => {
      const [create, ...steps] = migration("0177_subscriptions").split("--> statement-breakpoint");
      db.exec(create!);
      // Simulate a silent write failure without changing the migration under test.
      db.exec(`CREATE TEMP TRIGGER damage_copy AFTER INSERT ON __new_event_deliveries
        WHEN NEW.attempts = 2 BEGIN ${damage}; END;`);
      for (const step of steps) db.exec(step);
    });
    expect(upgrade).toThrow("event_deliveries_copy_complete");
    expect(snapshot()).toEqual(before);
    expect(db.prepare("SELECT name FROM sqlite_temp_master").all()).toEqual([]);
    db.transaction(() => db.exec(migration("0177_subscriptions")))();
    expect(db.prepare("SELECT count(*) FROM event_deliveries").pluck().get()).toBe(2);
  } finally {
    db.close();
  }
});

it("reads only pending deliveries in due order without sorting the backlog", () => {
  const db = new Database(":memory:");
  try {
    makeLegacyQueue(db);
    db.exec(migration("0177_subscriptions"));
    const plans: string[] = [];
    const repo = new EventDeliveriesRepository(
      drizzle(db, {
        logger: {
          logQuery(query, params) {
            const steps = db.prepare("EXPLAIN QUERY PLAN " + query).all(...params) as {
              detail: string;
            }[];
            plans.push(...steps.map((s) => s.detail));
          },
        },
      }),
    );
    repo.mailTopics();
    expect(plans.join(" ")).not.toMatch(/\bevents\b/);
    plans.length = 0;
    repo.pending("mail", [1], 9);
    expect(plans.join(" ")).toContain("event_deliveries_due_idx");
    expect(plans.join(" ")).not.toMatch(/TEMP B-TREE|SCAN |CORRELATED/);
  } finally {
    db.close();
  }
});

it.each([
  "alice@example.org",
  "a".repeat(205) + "@example.com",
])("upgrades a mailbox in queue order without reusing a deleted seq (%#)", async (mailbox) => {
  rs.useFakeTimers({ now: new Date("2026-12-18T00:00:00Z") });
  const db = new Database(":memory:");
  try {
    makeLegacyQueue(db);
    db.exec(`INSERT INTO events VALUES(12,'old','id','source',NULL,'{}',1);
      DELETE FROM events;`);
    for (const id of ["b", "a"])
      db.prepare("INSERT INTO event_deliveries VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(
        "core:mail",
        JSON.stringify([topic, mailbox, id]),
        topic,
        "connector",
        JSON.stringify({ emailAddress: mailbox, messageId: id }),
        "2026-12-12T00:00:00.123Z",
        JSON.stringify([topic, mailbox]),
        2,
        999,
        "offline",
        123,
      );
    db.transaction(() => db.exec(migration("0177_subscriptions")))();
    const events = new Events(drizzle(db));
    expect(
      db
        .prepare(
          "SELECT seq,event_id,published_at,data,subscription,events.ordering_key,attempts,next_attempt_at FROM events JOIN event_deliveries USING(seq) ORDER BY seq",
        )
        .all(),
    ).toEqual(
      ["a", "b"].map((id, i) => ({
        seq: 13 + i,
        event_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        published_at: Date.parse("2026-12-12T00:00:00.123Z"),
        data: JSON.stringify({ emailAddress: mailbox, messageId: id }),
        subscription: `core:mail:${topic}`,
        ordering_key: null,
        attempts: 2,
        next_attempt_at: 999,
      })),
    );
    const ids = db.prepare("SELECT event_id FROM events ORDER BY seq").pluck().all();
    expect(new Set(ids).size).toBe(2);
    const mail = new MailSubscriptions(events, []);
    const seen: string[] = [];
    mail.register((event) => {
      seen.push(String(event.data.messageId));
      if (seen.length === 1) throw new Error("temporary message failure");
      return "taken";
    });
    events.publish(topic, {
      id: "new",
      publisher: "connector",
      data: { emailAddress: mailbox, messageId: "new" },
    });
    mail.start();
    await settle();
    expect(seen).toEqual(["a", "b", "new"]);
    mail.retryNow();
    await settle();
    expect(seen).toEqual(["a", "b", "new", "a"]);
    expect(db.prepare("SELECT seq FROM event_deliveries").all()).toEqual([]);
    expect(
      db
        .prepare("SELECT event_id FROM events WHERE seq IN (13,14) AND data='{}' ORDER BY seq")
        .pluck()
        .all(),
    ).toEqual(ids);
    await events.stop();
  } finally {
    rs.useRealTimers();
    db.close();
  }
});
