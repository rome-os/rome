import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { sql } from "drizzle-orm";
import { createTestDb } from "../../test/db.js";
import { Events } from "../../events/events.js";
import { EventService } from "../../events/event-service.js";
import { EventCatalog } from "../../event-catalog.js";
import { resumeGithubEvents, watchGithubRecovery } from "./pending.js";

const warn = rs.hoisted(() => rs.fn());
rs.mock("../../logger.js", () => ({
  createLogger: () => ({ warn, error: rs.fn(), info: rs.fn(), debug: rs.fn() }),
}));

const topic = "provider:event:github.issues";
let t: ReturnType<typeof createTestDb>;
let events: Events;
let service: EventService;
let catalog: EventCatalog;
let stop: () => void;
const now = () => Math.floor(Date.now() / 1000);
function add(id: string, delay = 0, provider = "github", age = 0, attempts = 0) {
  t.db.run(sql`INSERT INTO connector__emitted_events(event_id,provider,topic,event_type,received_at,payload_json,publish_attempts,next_attempt_at)
 VALUES(${id},${provider},${topic},'issues',${now() - age},${JSON.stringify({ action: "opened", id })},${attempts},${delay ? now() + delay : null})`);
}
function state(id: string) {
  return t.db.get(
    sql`SELECT published_at,publish_attempts,next_attempt_at FROM connector__emitted_events WHERE event_id=${id}`,
  );
}
beforeEach(() => {
  warn.mockClear();
  rs.useFakeTimers();
  rs.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  t = createTestDb();
  events = new Events(t.db);
  catalog = new EventCatalog();
  service = new EventService(events, catalog);
  stop = () => {};
});
afterEach(() => {
  stop();
  events.stop();
  t.close();
  rs.useRealTimers();
});
function install() {
  for (const name of [
    "0000_absurd_loners",
    "0001_purge_orphaned_api_key",
    "0002_outbox_publish_state",
  ]) {
    const source = readFileSync(
      new URL(
        "../../../../../rome_apps/connector/src/db/migrations/" + name + ".sql",
        import.meta.url,
      ),
      "utf8",
    );
    for (const statement of source.split("--> statement-breakpoint"))
      if (statement.trim()) t.db.run(sql.raw(statement));
  }
}
it("does nothing without Connector or before it has an outbox", () => {
  stop = resumeGithubEvents(t.db, service, () => true);
  stop();
  install();
  const timers = rs.getTimerCount();
  stop = resumeGithubEvents(t.db, service, () => true);
  expect(rs.getTimerCount()).toBe(timers);
});
it("finishes only the initial IDs, respecting another publisher's claim and a lost acknowledgement", async () => {
  install();
  add("claimed", 900);
  add("published", 900);
  add("deferred", 3840);
  add("other", 0, "google");
  add("expired", 0, "github", 86401);
  add("abandoned", 0, "github", 0, 5);
  await service.publish({
    name: topic,
    id: "published",
    source: "connector",
    payload: { action: "opened" },
  });
  await rs.advanceTimersByTimeAsync(0);
  const heard: unknown[] = [];
  events.listen(topic, (e) => {
    heard.push([e.id, e.publisher, e.data]);
  });
  const timers = rs.getTimerCount();
  stop = resumeGithubEvents(t.db, service, () => true);
  add("late");
  await rs.advanceTimersByTimeAsync(899000);
  expect(state("expired")).toMatchObject({ publish_attempts: 5 });
  expect(heard).toEqual([]);
  await rs.advanceTimersByTimeAsync(1001);
  expect(heard).toEqual([["claimed", "connector", { action: "opened", id: "claimed" }]]);
  expect(state("published")).toMatchObject({ published_at: now() });
  t.db.run(
    sql`UPDATE connector__emitted_events SET published_at=${now()} WHERE event_id='deferred'`,
  );
  await rs.advanceTimersByTimeAsync(2940000);
  expect(heard).toHaveLength(1);
  for (const id of ["late", "other", "abandoned"])
    expect(state(id)).toMatchObject({ published_at: null });
  expect(rs.getTimerCount()).toBe(timers);
});
it("rechecks a renewed lease, stops on disable and resumes from storage", async () => {
  install();
  add("one", 60);
  stop = resumeGithubEvents(t.db, service, () => true);
  t.db.run(sql`UPDATE connector__emitted_events SET next_attempt_at=${now() + 120}`);
  await rs.advanceTimersByTimeAsync(60000);
  expect(state("one")).toMatchObject({ published_at: null });
  stop();
  await rs.advanceTimersByTimeAsync(60000);
  expect(state("one")).toMatchObject({ published_at: null });
  stop = resumeGithubEvents(t.db, service, () => true);
  await rs.advanceTimersByTimeAsync(10);
  expect(state("one")).toMatchObject({ published_at: now() });
});

it("backs off one failure without holding up other IDs and stops at five", async () => {
  install();
  add("broken", 0, "github", 0, 3);
  add("healthy");
  t.db.run(
    sql`UPDATE connector__emitted_events SET payload_json='private-sample' WHERE event_id='broken'`,
  );
  stop = resumeGithubEvents(t.db, service, () => true);
  await rs.advanceTimersByTimeAsync(0);
  expect(warn).toHaveBeenCalledWith(
    "GitHub event not published",
    expect.objectContaining({ error: "invalid_json" }),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toContain("private-sample");
  expect(state("broken")).toMatchObject({ publish_attempts: 4, next_attempt_at: now() + 3840 });
  expect(state("healthy")).toMatchObject({ published_at: now() });
  await rs.advanceTimersByTimeAsync(3840000);
  expect(state("broken")).toMatchObject({
    published_at: null,
    publish_attempts: 5,
    next_attempt_at: null,
  });
});

it("yields between groups and stops before the next group when disabled", async () => {
  install();
  for (let i = 0; i < 40; i++) add(String(i));
  stop = resumeGithubEvents(t.db, service, () => true);
  await rs.advanceTimersByTimeAsync(0);
  expect(state("31")).toMatchObject({ published_at: now() });
  stop();
  await rs.advanceTimersByTimeAsync(100);
  expect(state("32")).toMatchObject({ published_at: null });
});

it("rolls back the event if recording publication fails and only delivers the retry", async () => {
  install();
  add("rollback");
  const heard: string[] = [];
  events.listen(topic, (e) => {
    heard.push(e.id);
  });
  t.db.run(sql`CREATE TRIGGER fail_mark BEFORE UPDATE ON connector__emitted_events
 BEGIN SELECT RAISE(ABORT, 'write interrupted'); END`);
  stop = resumeGithubEvents(t.db, service, () => true);
  await rs.advanceTimersByTimeAsync(100);
  expect(heard).toEqual([]);
  expect(state("rollback")).toMatchObject({ published_at: null });
  expect(catalog.get(topic)).toBeUndefined();
  t.db.run(sql`DROP TRIGGER fail_mark`);
  await rs.advanceTimersByTimeAsync(1000);
  expect(heard).toEqual(["rollback"]);
  expect(catalog.get(topic)).toBeDefined();
  expect(state("rollback")).toMatchObject({ published_at: now() });
});

it("checks that Connector is still enabled when a lease expires", async () => {
  install();
  add("disabled", 60);
  let enabled = true;
  stop = resumeGithubEvents(t.db, service, () => enabled);
  enabled = false;
  await rs.advanceTimersByTimeAsync(60001);
  expect(state("disabled")).toMatchObject({ published_at: null });
});

it("retries an interrupted Events insert without spending the last delivery attempt", async () => {
  install();
  add("valid", 0, "github", 0, 4);
  t.db.run(sql`CREATE TRIGGER fail_event BEFORE INSERT ON events
 BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  stop = resumeGithubEvents(t.db, service, () => true);
  await rs.advanceTimersByTimeAsync(100);
  expect(state("valid")).toMatchObject({ publish_attempts: 4, published_at: null });
  t.db.run(sql`DROP TRIGGER fail_event`);
  await rs.advanceTimersByTimeAsync(1000);
  expect(state("valid")).toMatchObject({ publish_attempts: 4, published_at: now() });
});
it("ignores a refresh while active and takes another snapshot on reactivation", async () => {
  install();
  let enabled = true;
  let refresh!: () => void;
  const active = () => enabled;
  stop = watchGithubRecovery(t.db, service, active, (callback) => {
    refresh = callback;
    return () => {};
  });
  add("new");
  refresh();
  await rs.advanceTimersByTimeAsync(10);
  expect(state("new")).toMatchObject({ published_at: null });
  enabled = false;
  refresh();
  enabled = true;
  refresh();
  await rs.advanceTimersByTimeAsync(10);
  expect(state("new")).toMatchObject({ published_at: now() });
});

it("gives successive IDs independent storage retries", async () => {
  install();
  const tried = new Set<string>();
  for (let i = 0; i < 6; i++) add(String(i));
  stop = resumeGithubEvents(
    t.db,
    {
      keep(event) {
        if (!tried.has(event.id!)) {
          tried.add(event.id!);
          throw Error("interrupted");
        }
        return service.keep(event);
      },
      observe: (event) => service.observe(event),
    },
    () => true,
  );
  await rs.advanceTimersByTimeAsync(100000);
  for (let i = 0; i < 6; i++)
    expect(state(String(i))).toMatchObject({
      published_at: expect.any(Number),
      publish_attempts: 0,
    });
});

it("notices a live worker shortening a lease to a retry before the event expires", async () => {
  install();
  add("short", 900, "github", 85800);
  stop = resumeGithubEvents(t.db, service, () => true);
  await rs.advanceTimersByTimeAsync(1000);
  t.db.run(
    sql`UPDATE connector__emitted_events SET next_attempt_at=${now() + 60},publish_attempts=1`,
  );
  await rs.advanceTimersByTimeAsync(59000);
  expect(state("short")).toMatchObject({ published_at: null });
  await rs.advanceTimersByTimeAsync(60000);
  expect(state("short")).toMatchObject({ published_at: expect.any(Number), publish_attempts: 1 });
});

it("ignores an activation callback captured before shutdown", async () => {
  install();
  add("after-stop");
  let enabled = false;
  let refresh!: () => void;
  stop = watchGithubRecovery(
    t.db,
    service,
    () => enabled,
    (callback) => {
      refresh = callback;
      return () => {};
    },
  );
  stop();
  enabled = true;
  refresh();
  await rs.advanceTimersByTimeAsync(10);
  expect(state("after-stop")).toMatchObject({ published_at: null });
});
