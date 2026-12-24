import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import type { Cron } from "croner";
import {
  EventBusTriggerProvider,
  matchesSource,
  matchesFilter,
} from "./event-bus-trigger-provider.js";
import { Events } from "../events/events.js";
import { createTestDb } from "../test/db.js";
import { eventsHandedOn, testEvents, type TestEvents } from "../test/events.js";
import type { Routine, Trigger } from "./types.js";

function buildRoutine(overrides: Partial<Routine> & { trigger: Trigger }): Routine {
  return {
    id: overrides.id ?? "r-1",
    name: overrides.name ?? "test",
    enabled: overrides.enabled ?? true,
    trigger: overrides.trigger,
    actionName: overrides.actionName ?? "noop",
    args: overrides.args ?? {},
    createdAt: overrides.createdAt ?? new Date(),
  };
}

function publish(
  bus: TestEvents,
  overrides: { name?: string; source?: string; payload?: Record<string, unknown> } = {},
): void {
  bus.publish({
    name: overrides.name ?? "evt",
    source: overrides.source ?? "src",
    payload: overrides.payload ?? {},
  });
}

/** Records the `update` calls the provider makes (a `once` routine disables
 * itself through it). */
function fakeRepo() {
  const updates: Array<{ id: string; data: { enabled?: boolean } }> = [];
  return {
    updates,
    async update(id: string, data: { enabled?: boolean }) {
      updates.push({ id, data });
    },
  };
}

// Reach into the provider's private registrations to fire a wait's deadline
// timer with `Cron.trigger()`, croner's public "fire the callback now" API, as
// the schedule provider's tests do. Waiting out the wall clock was flaky: croner
// counts in whole seconds, so a deadline can fire up to a second late.
function deadlineTimerFor(provider: EventBusTriggerProvider, routineId: string): Cron {
  const registrations = (provider as unknown as { registrations: Map<string, { deadline?: Cron }> })
    .registrations;
  const timer = registrations.get(routineId)?.deadline;
  if (!timer) throw new Error(`no deadline timer for routine ${routineId}`);
  return timer;
}

/** Let the provider's fire-and-forget chain (disable, then fire) settle. */
async function flush(): Promise<void> {
  await eventsHandedOn();
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("EventBusTriggerProvider", () => {
  let bus: TestEvents;
  let repo: ReturnType<typeof fakeRepo>;
  let provider: EventBusTriggerProvider;

  beforeEach(() => {
    bus = testEvents();
    repo = fakeRepo();
    provider = new EventBusTriggerProvider(bus.events, repo);
  });

  it("ends a once wait at its deadline when no event came, and never fires it twice", async () => {
    const fired: Record<string, unknown>[] = [];
    const routine = buildRoutine({
      trigger: { type: "event-bus", eventName: "ci.done", once: true },
      args: {
        deadline: new Date(Date.now() + 60 * 60_000).toISOString(),
        waitingFor: "the CI run",
      },
    });
    await provider.activate(routine, async (payload) => void fired.push(payload));
    await flush();
    expect(fired).toEqual([]);
    await deadlineTimerFor(provider, routine.id).trigger();
    await flush();
    expect(fired).toEqual([
      expect.objectContaining({ deadlinePassed: true, waitingFor: "the CI run" }),
    ]);
    expect(repo.updates).toEqual([{ id: routine.id, data: { enabled: false } }]);
    publish(bus, { name: "ci.done" });
    await flush();
    expect(fired).toHaveLength(1);
  });

  it("stops the earlier deadline when a routine activates again", async () => {
    const routine = buildRoutine({
      trigger: { type: "event-bus", eventName: "ci.done", once: true },
      args: { deadline: new Date(Date.now() + 60 * 60_000).toISOString() },
    });
    await provider.activate(routine, async () => {});
    const first = deadlineTimerFor(provider, routine.id);
    await provider.activate(routine, async () => {});
    expect(first.isStopped()).toBe(true);
    expect(deadlineTimerFor(provider, routine.id)).not.toBe(first);
  });

  it("fires a routine that names an account on that account's events only", async () => {
    const fired: Record<string, unknown[]> = { work: [], any: [] };
    const trigger = { type: "event-bus", eventName: "mail" } as const;
    const work = buildRoutine({ id: "work", trigger: { ...trigger, account: "yu@acme.com" } });
    await provider.activate(work, async ({ account }) => void fired.work.push(account));
    await provider.activate(
      buildRoutine({ id: "any", trigger }),
      async ({ account }) => void fired.any.push(account),
    );
    publish(bus, { name: "mail", payload: { account: "yu@home.com" } });
    publish(bus, { name: "mail", payload: { account: "Yu@acme.com" } });
    publish(bus, { name: "mail", payload: {} });
    await flush();
    expect(fired).toEqual({
      work: ["Yu@acme.com"],
      any: ["yu@home.com", "Yu@acme.com", undefined],
    });
  });

  it("ends a once wait whose deadline passed while Rome was down when it activates", async () => {
    const fired: Record<string, unknown>[] = [];
    const routine = buildRoutine({
      trigger: { type: "event-bus", eventName: "ci.done", once: true },
      args: { deadline: "2001-01-01T00:00:00Z" },
    });
    await provider.activate(routine, async (payload) => void fired.push(payload));
    await flush();
    expect(fired).toEqual([expect.objectContaining({ deadlinePassed: true })]);
  });

  it("never fires another once routine on a retired event", async () => {
    const fired: Record<string, unknown>[] = [];
    const routine = buildRoutine({
      actionName: "system:summon",
      trigger: {
        type: "event-bus",
        eventName: "provider:event:notion.notion_comment_created",
        once: true,
      },
      args: { deadline: new Date(Date.now() - 1000).toISOString() },
    });
    await provider.activate(routine, async (payload) => void fired.push(payload));
    publish(bus, { name: "provider:event:notion.notion_comment_created" });
    await flush();
    expect(fired).toEqual([]);
    expect(repo.updates).toEqual([]);
  });

  it("ends a defer wait on a retired event as it activates, and says why", async () => {
    const fired: Record<string, unknown>[] = [];
    const routine = buildRoutine({
      actionName: "system:resume_session",
      trigger: {
        type: "event-bus",
        eventName: "provider:event:notion.notion_comment_created",
        once: true,
      },
      args: { deadline: new Date(Date.now() + 60 * 60_000).toISOString() },
    });
    await provider.activate(routine, async (payload) => void fired.push(payload));
    await flush();
    expect(fired).toEqual([
      { eventRetired: true, reason: expect.stringContaining("no longer receives Notion events") },
    ]);
    expect(repo.updates).toEqual([{ id: routine.id, data: { enabled: false } }]);
  });

  it("lets an event published just before the deadline win over it", async () => {
    const fired: Record<string, unknown>[] = [];
    const routine = buildRoutine({
      trigger: { type: "event-bus", eventName: "ci.done", once: true },
      args: { deadline: new Date(Date.now() + 60 * 60_000).toISOString() },
    });
    await provider.activate(routine, async (payload) => void fired.push(payload));
    publish(bus, { name: "ci.done", payload: { ok: 1 } });
    await deadlineTimerFor(provider, routine.id).trigger();
    await flush();
    await flush();
    expect(fired).toEqual([{ ok: 1 }]);
  });

  it("lets the deadline win over an event published after it", async () => {
    // Events whose clock is two hours ahead, so its events come after the deadline.
    const late = new Events(createTestDb().db, { now: () => Date.now() + 2 * 60 * 60_000 });
    provider = new EventBusTriggerProvider(late, repo);
    const fired: Record<string, unknown>[] = [];
    const routine = buildRoutine({
      trigger: { type: "event-bus", eventName: "ci.done", once: true },
      args: { deadline: new Date(Date.now() + 60 * 60_000).toISOString() },
    });
    await provider.activate(routine, async (payload) => void fired.push(payload));
    const timer = deadlineTimerFor(provider, routine.id);
    late.publish("ci.done", { publisher: "test", data: { ok: 1 } });
    await flush();
    await timer.trigger();
    await flush();
    expect(fired).toEqual([expect.objectContaining({ deadlinePassed: true })]);
    late.stop();
  });

  it("lets an event published before the deadline win when the routine activates again after it", async () => {
    // Events whose clock is an hour behind, so its event comes before the deadline.
    const early = new Events(createTestDb().db, { now: () => Date.now() - 60 * 60_000 });
    provider = new EventBusTriggerProvider(early, repo);
    const fired: Record<string, unknown>[] = [];
    const routine = buildRoutine({
      trigger: { type: "event-bus", eventName: "ci.done", once: true },
      args: { deadline: new Date(Date.now() - 60_000).toISOString() },
    });
    await provider.activate(routine, async (payload) => void fired.push(payload));
    early.publish("ci.done", { publisher: "test", data: { ok: 1 } });
    await provider.activate(routine, async (payload) => void fired.push(payload));
    await flush();
    await flush();
    expect(fired).toEqual([{ ok: 1 }]);
    early.stop();
  });

  it("does not end a wait the routine got by activating again after its deadline fired", async () => {
    const fired: Record<string, unknown>[] = [];
    const routine = buildRoutine({
      trigger: { type: "event-bus", eventName: "ci.done", once: true },
      args: { deadline: new Date(Date.now() + 60 * 60_000).toISOString() },
    });
    await provider.activate(routine, async (payload) => void fired.push(payload));
    const first = deadlineTimerFor(provider, routine.id);
    const fires = first.trigger();
    await provider.activate(routine, async (payload) => void fired.push(payload));
    await fires;
    await flush();
    expect(fired).toEqual([]);
    expect(provider.isActive(routine.id)).toBe(true);
  });

  it("drops a wait's deadline once its event came", async () => {
    const fired: Record<string, unknown>[] = [];
    const routine = buildRoutine({
      trigger: { type: "event-bus", eventName: "ci.done", once: true },
      args: { deadline: new Date(Date.now() + 60).toISOString() },
    });
    await provider.activate(routine, async (payload) => void fired.push(payload));
    publish(bus, { name: "ci.done", payload: { ok: 1 } });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await flush();
    expect(fired).toEqual([{ ok: 1 }]);
  });

  it("fires a routine when a matching event is published, with the payload", async () => {
    const fired: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({ id: "r-1", trigger: { type: "event-bus", eventName: "order.created" } }),
      async (p) => {
        fired.push(p);
      },
    );

    publish(bus, { name: "order.created", payload: { orderId: 42 } });

    await flush();
    expect(fired).toEqual([{ orderId: 42 }]);
  });

  it("does not fire when the event name differs", async () => {
    const fired: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({ trigger: { type: "event-bus", eventName: "order.created" } }),
      async (p) => {
        fired.push(p);
      },
    );

    publish(bus, { name: "order.shipped" });

    await flush();
    expect(fired).toHaveLength(0);
  });

  it("honors sourcePattern as an include/exclude filter", async () => {
    const fired: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({
        trigger: { type: "event-bus", eventName: "evt", sourcePattern: "connector*" },
      }),
      async (p) => {
        fired.push(p);
      },
    );

    const missed: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({
        id: "r-2",
        trigger: { type: "event-bus", eventName: "evt", sourcePattern: "other-app" },
      }),
      async (p) => {
        missed.push(p);
      },
    );

    // A topic has one publisher, so the pattern matches all of its events or none.
    publish(bus, { name: "evt", source: "connector.gmail", payload: { ok: true } });
    await flush();

    expect(fired).toEqual([{ ok: true }]);
    expect(missed).toEqual([]);
  });

  it("fires only when every payload filter condition matches", async () => {
    const fired: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({
        trigger: {
          type: "event-bus",
          eventName: "connector:GMAIL_NEW_MESSAGE",
          filter: [{ field: "from.email", equals: "dana@example.com" }],
        },
      }),
      async (p) => {
        fired.push(p);
      },
    );

    publish(bus, {
      name: "connector:GMAIL_NEW_MESSAGE",
      payload: { from: { email: "dana@example.com" }, subject: "rent" },
    });
    publish(bus, {
      name: "connector:GMAIL_NEW_MESSAGE",
      payload: { from: { email: "spam@example.com" }, subject: "sale" },
    });

    await flush();
    expect(fired).toEqual([{ from: { email: "dana@example.com" }, subject: "rent" }]);
  });

  it("requires all conditions to hold (AND), not any", async () => {
    const fired: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({
        trigger: {
          type: "event-bus",
          eventName: "evt",
          filter: [
            { field: "from", equals: "dana" },
            { field: "label", equals: "important" },
          ],
        },
      }),
      async (p) => {
        fired.push(p);
      },
    );

    // Right sender, wrong label — must not fire.
    publish(bus, { name: "evt", payload: { from: "dana", label: "promo" } });
    await flush();
    expect(fired).toHaveLength(0);

    publish(bus, { name: "evt", payload: { from: "dana", label: "important" } });
    await flush();
    expect(fired).toHaveLength(1);
  });

  it("never fires on an event published before it was activated", async () => {
    const early: Record<string, unknown>[] = [];
    const late: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({ id: "early", trigger: { type: "event-bus", eventName: "evt" } }),
      async (p) => void early.push(p),
    );
    // Published, not yet handed on, when the second routine is activated.
    publish(bus, { name: "evt", payload: { n: 1 } });
    await provider.activate(
      buildRoutine({ id: "late", trigger: { type: "event-bus", eventName: "evt" } }),
      async (p) => void late.push(p),
    );
    await flush();
    expect(early).toEqual([{ n: 1 }]);
    expect(late).toEqual([]);
  });

  it("fires on an event published while it was active", async () => {
    const fired: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({ id: "r-1", trigger: { type: "event-bus", eventName: "evt" } }),
      async (p) => void fired.push(p),
    );
    publish(bus, { name: "evt", payload: { n: 1 } });
    // Another routine on the topic coming and going does not take its event.
    await provider.activate(
      buildRoutine({ id: "r-2", trigger: { type: "event-bus", eventName: "evt" } }),
      async () => {},
    );
    provider.deactivate("r-2");
    await flush();
    expect(fired).toEqual([{ n: 1 }]);
  });

  it("fires once, with the new activation, on an event published just before it activated again", async () => {
    const fired: string[] = [];
    const routine = buildRoutine({ id: "r-1", trigger: { type: "event-bus", eventName: "evt" } });
    await provider.activate(routine, async () => void fired.push("old"));
    publish(bus, { name: "evt" });
    provider.deactivate("r-1");
    await provider.activate(routine, async () => void fired.push("new"));
    await flush();
    expect(fired).toEqual(["new"]);
  });

  it("does not fire on an event published just before it was deactivated", async () => {
    const fired: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({ id: "r-1", trigger: { type: "event-bus", eventName: "evt" } }),
      async (p) => void fired.push(p),
    );
    publish(bus, { name: "evt" });
    provider.deactivate("r-1");
    await flush();
    expect(fired).toEqual([]);
  });

  it("does not fire on its old topic's event once it activated again on another topic", async () => {
    const fired: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({ id: "r-1", trigger: { type: "event-bus", eventName: "old" } }),
      async (p) => void fired.push(p),
    );
    publish(bus, { name: "old" });
    await provider.activate(
      buildRoutine({ id: "r-1", trigger: { type: "event-bus", eventName: "new" } }),
      async (p) => void fired.push(p),
    );
    await flush();
    expect(fired).toEqual([]);
  });

  it("activates a routine whose event name no event can have, and never fires it", async () => {
    const fired: Record<string, unknown>[] = [];
    for (const [id, eventName] of [
      ["tab", "order\tcreated"],
      ["newline", "order.created\n"],
      ["empty", ""],
    ]) {
      await provider.activate(
        buildRoutine({ id, trigger: { type: "event-bus", eventName } }),
        async (p) => void fired.push(p),
      );
      expect(provider.isActive(id)).toBe(true);
      provider.deactivate(id);
    }
    publish(bus, { name: "order.created" });
    await flush();
    expect(fired).toEqual([]);
  });

  it("stops firing after deactivate and reflects isActive", async () => {
    const fired: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({ id: "r-9", trigger: { type: "event-bus", eventName: "evt" } }),
      async (p) => {
        fired.push(p);
      },
    );
    expect(provider.isActive("r-9")).toBe(true);

    provider.deactivate("r-9");
    expect(provider.isActive("r-9")).toBe(false);

    publish(bus, { name: "evt" });
    await flush();
    expect(fired).toHaveLength(0);
  });

  it("stop() unsubscribes from the bus and clears registrations", async () => {
    const fired: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({ trigger: { type: "event-bus", eventName: "evt" } }),
      async (p) => {
        fired.push(p);
      },
    );

    provider.stop();
    publish(bus, { name: "evt" });

    await flush();
    expect(fired).toHaveLength(0);
  });
});

describe("EventBusTriggerProvider once routines", () => {
  let bus: TestEvents;
  let repo: ReturnType<typeof fakeRepo>;
  let provider: EventBusTriggerProvider;

  beforeEach(() => {
    bus = testEvents();
    repo = fakeRepo();
    provider = new EventBusTriggerProvider(bus.events, repo);
  });

  afterEach(() => {
    provider.stop();
  });

  it("fires on the first matching event only and disables the routine", async () => {
    const fired: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({
        id: "once-1",
        trigger: { type: "event-bus", eventName: "ci.done", once: true },
      }),
      async (p) => {
        fired.push(p);
      },
    );

    publish(bus, { name: "ci.done", payload: { run: 1 } });
    publish(bus, { name: "ci.done", payload: { run: 2 } });
    await flush();

    expect(fired).toEqual([{ run: 1 }]);
    expect(repo.updates).toEqual([{ id: "once-1", data: { enabled: false } }]);
    expect(provider.isActive("once-1")).toBe(false);
  });

  it("skips non-matching events and still waits for a match", async () => {
    const fired: Record<string, unknown>[] = [];
    await provider.activate(
      buildRoutine({
        id: "once-2",
        trigger: {
          type: "event-bus",
          eventName: "ci.done",
          once: true,
          filter: [{ field: "branch", equals: "feat" }],
        },
      }),
      async (p) => {
        fired.push(p);
      },
    );

    publish(bus, { name: "ci.done", payload: { branch: "main" } });
    await flush();
    expect(fired).toEqual([]);
    expect(provider.isActive("once-2")).toBe(true);

    publish(bus, { name: "ci.done", payload: { branch: "feat" } });
    await flush();
    expect(fired).toEqual([{ branch: "feat" }]);
  });

  it("does not disable a routine that is not once", async () => {
    await provider.activate(
      buildRoutine({ id: "many", trigger: { type: "event-bus", eventName: "ci.done" } }),
      async () => {},
    );
    publish(bus, { name: "ci.done" });
    await flush();
    expect(repo.updates).toEqual([]);
    expect(provider.isActive("many")).toBe(true);
  });
});

describe("matchesSource", () => {
  it("matches exactly when there is no wildcard", () => {
    expect(matchesSource("connector", "connector")).toBe(true);
    expect(matchesSource("connector", "connector.gmail")).toBe(false);
  });

  it("treats * as any run of characters", () => {
    expect(matchesSource("connector*", "connector.gmail")).toBe(true);
    expect(matchesSource("*gmail*", "connector.gmail.received")).toBe(true);
    expect(matchesSource("connector.*.received", "connector.gmail.received")).toBe(true);
    expect(matchesSource("connector*", "slack.message")).toBe(false);
  });

  it("does not let regex metacharacters in the pattern leak through", () => {
    // The dot is literal, so "a.b" must not match "axb".
    expect(matchesSource("a.b", "axb")).toBe(false);
  });
});

describe("matchesFilter", () => {
  it("reads dot-paths into nested payloads", () => {
    expect(
      matchesFilter([{ field: "from.email", equals: "a@b.com" }], { from: { email: "a@b.com" } }),
    ).toBe(true);
    expect(
      matchesFilter([{ field: "from.email", equals: "a@b.com" }], { from: { email: "x@y.com" } }),
    ).toBe(false);
  });

  it("coerces non-string payload values before comparing", () => {
    expect(matchesFilter([{ field: "count", equals: "3" }], { count: 3 })).toBe(true);
  });

  it("fails a condition whose path is absent rather than matching loosely", () => {
    expect(matchesFilter([{ field: "from.email", equals: "a@b.com" }], { from: {} })).toBe(false);
    expect(matchesFilter([{ field: "missing", equals: "" }], {})).toBe(false);
  });

  it("matches when there are no conditions", () => {
    expect(matchesFilter([], { anything: true })).toBe(true);
  });
});
