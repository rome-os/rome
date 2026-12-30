// A routine on a source: when it is saved, and who listens to it and until when.

import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import type { ActionEngine } from "../apps/actions/engine.js";
import { Events } from "../events/events.js";
import { systemClock } from "../lib/clock.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { createRoutine } from "./create.js";
import { RoutineEngine } from "./engine.js";
import { EventBusTriggerProvider } from "./event-bus-trigger-provider.js";
import type { EventSource, Listen, ServiceEvents } from "./event-source.js";
import type { Trigger } from "./types.js";
import { changeRoutine, updateRoutine } from "./update.js";

const MAIL = { service: "mail", event: "new", args: {} };
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

let testDb: TestDb;
beforeEach(() => {
  testDb = createTestDb();
});
afterEach(() => testDb.close());

/** Services that send what is listened to, once `answers` says so. */
function rome() {
  const routines = new RoutinesRepository(testDb.db);
  const events = new Events(testDb.db);
  const listening = new Set<{ source: EventSource; tell(broken?: string): void }>();
  let asked = 0;
  const listen: Listen = (source, on) => {
    asked += 1;
    const heard = events.listen(`provider:event:${source.service}.${source.event}`, (event) =>
      on.event?.(event),
    );
    const entry = {
      source,
      tell: (broken?: string) =>
        on.status(broken ? { state: "broken", reason: broken } : { state: "working" }),
    };
    listening.add(entry);
    return () => {
      heard();
      listening.delete(entry);
    };
  };
  const serviceEvents: ServiceEvents = {
    listen,
    meant: ({ service, event, args, eventName }) =>
      service && event
        ? {
            eventName: `provider:event:${service}.${event}`,
            source: { service, event, args: args ?? {} },
          }
        : { eventName: eventName! },
  };
  const ran: unknown[] = [];
  const actionEngine = {
    run: async (_name: string, args: { __triggerPayload?: unknown }) => {
      ran.push(args.__triggerPayload);
      return { status: "success", result: null };
    },
  } as unknown as ActionEngine;
  const engine = new RoutineEngine(
    routines,
    new RoutineRunsRepository(testDb.db),
    actionEngine,
    0,
    systemClock,
  );
  const provider = new EventBusTriggerProvider(events, routines, serviceEvents);
  engine.registerProvider("event-bus", provider);
  const deps = {
    routines,
    routinesRepo: routines,
    engine,
    routineEngine: engine,
    actionRegistry: { has: () => true, isExplicit: () => false, validateArgs: () => null },
    resolveOneOffDate: async (trigger: Trigger) => trigger,
    serviceEvents,
  };
  return {
    routines,
    engine,
    provider,
    deps,
    ran,
    asked: () => asked,
    sources: () => [...listening].map(({ source }) => source),
    tell: async (broken?: string) => {
      for (const { tell } of listening) tell(broken);
      await settle();
    },
    publish: async (id: string, data: Record<string, unknown> = {}) => {
      events.publish("provider:event:mail.new", { id, publisher: "test", data });
      await settle();
    },
    create: (trigger: Record<string, unknown> = MAIL, more = {}) =>
      createRoutine(
        {
          name: "r",
          trigger: { type: "event-bus", ...trigger },
          actionName: "noop",
          ...more,
        } as never,
        deps,
      ),
  };
}

describe("a routine on a source", () => {
  it("is saved once its events reach Rome, and listens from then on", async () => {
    const { create, tell, routines, sources, publish, ran } = rome();
    const made = create();
    await settle();
    expect(await routines.findAll()).toEqual([]);
    await tell();
    expect(await made).toMatchObject({ status: "ok" });
    expect(await routines.findAll()).toMatchObject([
      { trigger: { ...MAIL, eventName: "provider:event:mail.new" } },
    ]);
    expect(sources()).toEqual([MAIL]);
    await publish("1", { n: 1 });
    expect(ran).toEqual([{ n: 1 }]);
  });

  it("is not saved when they do not, and nobody listens then", async () => {
    const { create, tell, routines, sources } = rome();
    const made = create();
    await settle();
    await tell("Sign in to Mail again.");
    expect(await made).toEqual({ status: "error", error: "Sign in to Mail again." });
    expect(await routines.findAll()).toEqual([]);
    expect(sources()).toEqual([]);
  });

  it("listens only while it is on", async () => {
    const { create, tell, routines, engine, sources, deps } = rome();
    const made = create();
    await settle();
    await tell();
    await made;
    const [{ id }] = await routines.findAll();
    await updateRoutine(deps, id, { enabled: false });
    expect(sources()).toEqual([]);
    await updateRoutine(deps, id, { enabled: true });
    expect(sources()).toEqual([MAIL]);
    await engine.deactivate(id);
    expect(sources()).toEqual([]);
  });

  it("goes on listening through a shutdown, which wants no less of the service", async () => {
    const { create, tell, provider, sources, publish, ran } = rome();
    const made = create();
    await settle();
    await tell();
    await made;
    provider.stop();
    expect(sources()).toEqual([MAIL]);
    await publish("1");
    expect(ran).toEqual([]);
  });

  it("runs once and is over when it is for one event", async () => {
    const { create, tell, sources, publish, ran } = rome();
    const made = create({ ...MAIL, once: true });
    await settle();
    await tell();
    await made;
    await publish("1");
    await publish("2");
    expect(ran).toHaveLength(1);
    expect(sources()).toEqual([]);
  });

  it("keeps its old trigger when the new one's events do not reach Rome", async () => {
    const { create, tell, routines, sources, deps } = rome();
    const made = create();
    await settle();
    await tell();
    await made;
    const [{ id, trigger }] = await routines.findAll();
    const other = { service: "code", event: "push", args: { repo: "a/b" } };
    const change = () => changeRoutine(deps, id, { trigger: { type: "event-bus", ...other } });
    const refused = change();
    await settle();
    await tell("No access to a/b.");
    expect(await refused).toEqual({ status: "refused", error: "No access to a/b." });
    expect((await routines.findById(id))!.trigger).toEqual(trigger);
    expect(sources()).toEqual([MAIL]);

    const taken = change();
    await settle();
    await tell();
    expect(await taken).toMatchObject({ status: "updated" });
    expect(sources()).toEqual([other]);
  });

  it("listens to the account's source once it names the account, without a gap", async () => {
    const { create, tell, routines, engine, sources, publish, ran } = rome();
    const made = create();
    await settle();
    await tell();
    await made;
    const [row] = await routines.findAll();
    const named = { ...(row.trigger as object), account: "yu@acme.com" } as Trigger;
    engine.takeAccounts([{ ...row, trigger: named } as never]);
    expect(sources()).toEqual([{ ...MAIL, account: "yu@acme.com" }]);
    await publish("1", { account: "Yu@acme.com" });
    await publish("2", { account: "mei@acme.com" });
    expect(ran).toEqual([{ account: "Yu@acme.com" }]);
  });

  it("says why its events reach Rome no more, until they do again or it is turned off", async () => {
    const { create, tell, routines, engine, deps } = rome();
    const made = create();
    await settle();
    await tell();
    await made;
    const [{ id }] = await routines.findAll();
    expect(engine.brokenReason(id)).toBeUndefined();
    await tell("Sign in to Mail again.");
    expect(engine.brokenReason(id)).toBe("Sign in to Mail again.");
    await tell();
    expect(engine.brokenReason(id)).toBeUndefined();
    await tell("Sign in to Mail again.");
    await updateRoutine(deps, id, { enabled: false });
    expect(engine.brokenReason(id)).toBeUndefined();
  });

  it.each([
    ["a place", { ...MAIL, args: { box: "a" } }],
    ["its name alone", { eventName: "provider:event:mail.new" }],
  ])("runs on no event still on its way from when it listened by %s", async (_, former) => {
    const { create, tell, routines, sources, publish, ran, deps } = rome();
    const made = create(former);
    await settle();
    await tell();
    await made;
    const [{ id }] = await routines.findAll();
    const published = publish("1");
    await updateRoutine(deps, id, {
      trigger: {
        type: "event-bus",
        eventName: "provider:event:mail.new",
        ...MAIL,
        args: { box: "b" },
      },
    });
    await published;
    expect(ran).toEqual([]);
    expect(sources()).toEqual([{ ...MAIL, args: { box: "b" } }]);
    await publish("2");
    expect(ran).toHaveLength(1);
  });

  it("asks no service for an app's own event", async () => {
    const { create, asked, routines } = rome();
    expect(await create({ eventName: "app:done" })).toMatchObject({ status: "ok" });
    expect(asked()).toBe(0);
    expect(await routines.findAll()).toHaveLength(1);
  });
});
