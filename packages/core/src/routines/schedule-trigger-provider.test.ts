import { describe, it, expect, beforeEach, afterEach, rs } from "@rstest/core";
import type { Cron } from "croner";
import {
  daysToOccurrence,
  localDayNumber,
  nextDateForLocalTime,
  ScheduleTriggerProvider,
} from "./schedule-trigger-provider.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import type { SessionActor } from "../access/session-actor.js";
import type { Routine, Trigger } from "./types.js";

// Reach into the provider's private `jobs` map to invoke `Cron.trigger()`
// directly. We deliberately bypass wall-clock waits and `rs.useFakeTimers`
// here — `Cron.trigger()` is croner's public "fire the callback now" API,
// which lets us assert what the provider's callback does without coupling
// to internal timer scheduling.
function jobFor(provider: ScheduleTriggerProvider, routineId: string): Cron {
  const job = (provider as unknown as { jobs: Map<string, Cron> }).jobs.get(routineId);
  if (!job) throw new Error(`no cron job for routine ${routineId}`);
  return job;
}

function buildRoutine(overrides: Partial<Routine> & { trigger: Trigger }): Routine {
  return {
    id: overrides.id ?? "r-1",
    name: overrides.name ?? "test",
    enabled: overrides.enabled ?? true,
    trigger: overrides.trigger,
    actionName: overrides.actionName ?? "noop",
    args: overrides.args ?? {},
    createdAt: overrides.createdAt ?? new Date(),
    lastFiredAt: overrides.lastFiredAt,
    nextRunAt: overrides.nextRunAt,
  };
}

describe("ScheduleTriggerProvider", () => {
  let testDb: TestDb;
  let repo: RoutinesRepository;
  let provider: ScheduleTriggerProvider;

  beforeEach(() => {
    testDb = createTestDb();
    repo = new RoutinesRepository(testDb.db);
    provider = new ScheduleTriggerProvider(repo);
  });

  afterEach(() => {
    provider.stop();
    testDb.close();
  });

  it("activates existing daily H:mm clocks", async () => {
    const routine = buildRoutine({
      trigger: {
        type: "schedule",
        localTime: "9:30",
        rrule: "FREQ=DAILY",
        tzid: "UTC",
        tzMode: "fixed",
      },
    });
    let fired = 0;
    await provider.activate(routine, async () => {
      fired++;
    });
    await jobFor(provider, routine.id).trigger();
    expect(fired).toBe(1);
  });

  it("runs one daily task at both 09 and 18 through DST, and stops both when deactivated", async () => {
    rs.useFakeTimers();
    try {
      rs.setSystemTime(new Date("2026-03-08T15:59:00Z"));
      const id = await repo.create({
        name: "Brief",
        trigger: {
          type: "schedule",
          tzMode: "fixed",
          tzid: "America/Los_Angeles",
          localTime: "09:00",
          rrule: "FREQ=DAILY;BYHOUR=9,18",
        },
        actionName: "noop",
        args: {},
      });
      const row = (await repo.findById(id))!;
      const fire = rs.fn(async () => {});
      await provider.activate(buildRoutine({ id, trigger: row.trigger as Trigger }), fire);
      expect((await repo.findById(id))?.nextRunAt?.toISOString()).toBe("2026-03-08T16:00:00.000Z");
      rs.setSystemTime(new Date("2026-03-08T16:00:00Z"));
      await jobFor(provider, id).trigger();
      expect((await repo.findById(id))?.nextRunAt?.toISOString()).toBe("2026-03-09T01:00:00.000Z");
      rs.setSystemTime(new Date("2026-03-09T01:00:00Z"));
      await jobFor(provider, id).trigger();
      expect(fire).toHaveBeenCalledTimes(2);
      await provider.deactivate(id);
      expect(provider.isActive(id)).toBe(false);
    } finally {
      rs.useRealTimers();
    }
  });
  it("preserves different-minute pairs without firing the hour/minute cross product", async () => {
    rs.useFakeTimers();
    try {
      rs.setSystemTime(new Date("2026-12-15T07:00:00Z"));
      const id = await repo.create({
        name: "Custom brief",
        trigger: {
          type: "schedule",
          tzMode: "fixed",
          tzid: "UTC",
          localTime: "08:15",
          rrule: "FREQ=DAILY;BYHOUR=8,19;BYMINUTE=15,30;BYSETPOS=1,4",
        },
        actionName: "noop",
        args: {},
      });
      const row = (await repo.findById(id))!;
      const fire = rs.fn(async () => {});
      await provider.activate(buildRoutine({ id, trigger: row.trigger as Trigger }), fire);
      for (const [time, count] of [
        ["08:15", 1],
        ["08:30", 1],
        ["19:15", 1],
        ["19:30", 2],
      ] as const) {
        rs.setSystemTime(new Date(`2026-12-15T${time}:00Z`));
        await jobFor(provider, id).trigger();
        expect(fire).toHaveBeenCalledTimes(count);
      }
    } finally {
      rs.useRealTimers();
    }
  });
  it("sets nextRunAt on activate for a recurring routine", async () => {
    const id = await repo.create({
      name: "recurring",
      trigger: {
        type: "schedule",
        tzid: "UTC",
        tzMode: "fixed",
        localTime: "09:00",
        rrule: "FREQ=DAILY",
      },
      actionName: "noop",
      args: {},
      enabled: true,
    });
    const row = await repo.findById(id);
    expect(row).toBeTruthy();
    const routine = buildRoutine({
      id,
      trigger: row!.trigger as Trigger,
    });

    // activate() now awaits its own DB writes — no setImmediate barrier needed.
    await provider.activate(routine, async () => {});

    const after = await repo.findById(id);
    expect(after?.nextRunAt).toBeInstanceOf(Date);
    expect(after!.nextRunAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it("wakes a defer whose time passed while Rome was down, and leaves another missed one-off alone", async () => {
    const past = {
      type: "schedule" as const,
      tzid: "UTC",
      tzMode: "fixed" as const,
      localTime: "09:00",
      date: "2001-01-01",
    };
    const make = (actionName: string) =>
      repo.create({ name: actionName, trigger: past, actionName, args: {}, enabled: true });
    const deferId = await make("system:resume_session");
    const otherId = await make("noop");
    const fired: string[] = [];
    for (const id of [deferId, otherId]) {
      const row = await repo.findById(id);
      await provider.activate(
        buildRoutine({ id, trigger: row!.trigger as Trigger, actionName: row!.actionName }),
        async () => void fired.push(id),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fired).toEqual([deferId]);
    expect((await repo.findById(deferId))?.enabled).toBe(false);
    expect((await repo.findById(otherId))?.enabled).toBe(true);
  });

  it.each([
    "noop",
    "system:resume_session",
  ])("%s: a one-off activated again while it fires does not fire twice", async (actionName) => {
    rs.useFakeTimers({ shouldAdvanceTime: false });
    try {
      rs.setSystemTime(new Date("2026-12-01T15:38:00Z"));
      const id = await repo.create({
        name: "one-off",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "15:39",
          date: "2026-12-01",
        },
        actionName,
        args: {},
        enabled: true,
      });
      const row = await repo.findById(id);
      const routine = buildRoutine({ id, trigger: row!.trigger as Trigger, actionName });
      let finish = () => {};
      const fire = rs.fn(() => new Promise<void>((resolve) => (finish = resolve)));
      await provider.activate(routine, fire);
      await rs.advanceTimersByTimeAsync(60_500);
      expect(fire).toHaveBeenCalledTimes(1);

      await provider.activate(routine, fire);
      await rs.advanceTimersByTimeAsync(5_000);
      finish();
      await rs.advanceTimersByTimeAsync(5_000);
      expect(fire).toHaveBeenCalledTimes(1);
      expect((await repo.findById(id))?.enabled).toBe(false);
    } finally {
      rs.useRealTimers();
    }
  });

  it("refuses a schedule with neither date nor rrule", async () => {
    const routine = buildRoutine({
      trigger: { type: "schedule", tzid: "UTC", tzMode: "fixed", localTime: "12:00" },
    });
    await provider.activate(routine, async () => {});
    expect(provider.isActive(routine.id)).toBe(false);
  });

  it("recurring: firing updates nextRunAt to a strictly later scheduled time", async () => {
    // Cron.trigger() is a manual fire — it does NOT advance the cron's internal
    // clock, so job.nextRun() returns the same calendar match unless we move
    // the system clock past it. Use fake timers + setSystemTime to position
    // before/after the daily 09:00 UTC boundary.
    rs.useFakeTimers({ shouldAdvanceTime: false });
    try {
      rs.setSystemTime(new Date("2026-05-25T08:59:00Z"));

      const id = await repo.create({
        name: "daily",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          // Pin to UTC so the asserted instants are host-zone-independent;
          // an unset tzMode would float to the host zone.
          tzMode: "fixed",
          localTime: "09:00",
          rrule: "FREQ=DAILY",
        },
        actionName: "noop",
        args: {},
        enabled: true,
      });
      const row = await repo.findById(id);
      const routine = buildRoutine({ id, trigger: row!.trigger as Trigger });

      await provider.activate(routine, async () => {});
      const initialNext = (await repo.findById(id))!.nextRunAt;
      expect(initialNext).toBeInstanceOf(Date);
      expect(initialNext!.toISOString()).toBe("2026-05-25T09:00:00.000Z");

      // Jump just past the scheduled boundary, then manually fire. The
      // post-fire updateNextRun should now resolve to tomorrow's 09:00.
      rs.setSystemTime(new Date("2026-05-25T09:00:01Z"));
      await jobFor(provider, id).trigger();

      const after = await repo.findById(id);
      expect(after?.nextRunAt).toBeInstanceOf(Date);
      // Truthiness alone would pass even if the callback's updateNextRun
      // were deleted (the initial value would persist).
      expect(after!.nextRunAt!.getTime()).toBeGreaterThan(initialNext!.getTime());
      expect(after!.nextRunAt!.toISOString()).toBe("2026-05-26T09:00:00.000Z");
      // Recurring routines stay enabled and active
      expect(after?.enabled).toBe(true);
      expect(provider.isActive(id)).toBe(true);
    } finally {
      rs.useRealTimers();
    }
  });

  it("every two days: fires two calendar days apart across a month end", async () => {
    // A day-of-month step (*/2) matches both Oct 31 and Nov 1. The interval
    // counts from the creation date instead: Oct 29, Oct 31, Nov 2.
    rs.useFakeTimers({ shouldAdvanceTime: false });
    try {
      rs.setSystemTime(new Date("2026-10-30T23:59:00Z"));
      const id = await repo.create({
        name: "every-two-days",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "00:00",
          rrule: "FREQ=DAILY;INTERVAL=2",
        },
        actionName: "noop",
        args: {},
        enabled: true,
      });
      const row = await repo.findById(id);
      const routine = buildRoutine({
        id,
        trigger: row!.trigger as Trigger,
        createdAt: new Date("2026-10-29T12:00:00Z"),
      });

      const fire = rs.fn(async () => {});
      await provider.activate(routine, fire);
      expect((await repo.findById(id))!.nextRunAt!.toISOString()).toBe("2026-10-31T00:00:00.000Z");

      rs.setSystemTime(new Date("2026-10-31T00:00:01Z"));
      await jobFor(provider, id).trigger();
      expect(fire).toHaveBeenCalledTimes(1);
      expect((await repo.findById(id))!.nextRunAt!.toISOString()).toBe("2026-11-02T00:00:00.000Z");

      // The plain daily cron still wakes on Nov 1; the provider skips it.
      rs.setSystemTime(new Date("2026-11-01T00:00:01Z"));
      await jobFor(provider, id).trigger();
      expect(fire).toHaveBeenCalledTimes(1);
      expect((await repo.findById(id))!.nextRunAt!.toISOString()).toBe("2026-11-02T00:00:00.000Z");

      rs.setSystemTime(new Date("2026-11-02T00:00:01Z"));
      await jobFor(provider, id).trigger();
      expect(fire).toHaveBeenCalledTimes(2);
      expect((await repo.findById(id))!.nextRunAt!.toISOString()).toBe("2026-11-04T00:00:00.000Z");
    } finally {
      rs.useRealTimers();
    }
  });

  it("every two days: a fire delayed past midnight still counts as the day it was due", async () => {
    // A host asleep through the 23:30 fire runs it once on wake, the next day.
    rs.useFakeTimers({ shouldAdvanceTime: false });
    try {
      rs.setSystemTime(new Date("2026-10-31T12:00:00Z"));
      const id = await repo.create({
        name: "late-fire",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "fixed",
          localTime: "23:30",
          rrule: "FREQ=DAILY;INTERVAL=2",
        },
        actionName: "noop",
        args: {},
        enabled: true,
      });
      const row = await repo.findById(id);
      const routine = buildRoutine({
        id,
        trigger: row!.trigger as Trigger,
        createdAt: new Date("2026-10-29T12:00:00Z"),
      });

      const fire = rs.fn(async () => {});
      await provider.activate(routine, fire);
      expect((await repo.findById(id))!.nextRunAt!.toISOString()).toBe("2026-10-31T23:30:00.000Z");

      rs.setSystemTime(new Date("2026-11-01T00:10:00Z"));
      await jobFor(provider, id).trigger();
      expect(fire).toHaveBeenCalledTimes(1);
      expect((await repo.findById(id))!.nextRunAt!.toISOString()).toBe("2026-11-02T23:30:00.000Z");
    } finally {
      rs.useRealTimers();
    }
  });

  it("every two days, floating: counts from the creation date in the guardian's current zone", async () => {
    // 2026-10-29T02:00Z is Oct 29 in UTC but Oct 28 in New York, so moving
    // the guardian between those zones shifts which days are occurrences.
    rs.useFakeTimers({ shouldAdvanceTime: false });
    let zone = "UTC";
    const floatingProvider = new ScheduleTriggerProvider(repo, async () => zone);
    try {
      rs.setSystemTime(new Date("2026-10-30T12:00:00Z"));
      const id = await repo.create({
        name: "floating-every-two-days",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          tzMode: "floating",
          localTime: "09:00",
          rrule: "FREQ=DAILY;INTERVAL=2",
        },
        actionName: "noop",
        args: {},
        enabled: true,
      });
      const row = await repo.findById(id);
      const routine = buildRoutine({
        id,
        trigger: row!.trigger as Trigger,
        createdAt: new Date("2026-10-29T02:00:00Z"),
      });

      await floatingProvider.activate(routine, async () => {});
      // UTC anchor Oct 29: Oct 31 09:00 UTC.
      expect((await repo.findById(id))!.nextRunAt!.toISOString()).toBe("2026-10-31T09:00:00.000Z");

      zone = "America/New_York";
      await floatingProvider.activate(routine, async () => {});
      // New York anchor Oct 28: Oct 30 09:00 EDT.
      expect((await repo.findById(id))!.nextRunAt!.toISOString()).toBe("2026-10-30T13:00:00.000Z");
    } finally {
      floatingProvider.stop();
      rs.useRealTimers();
    }
  });

  async function everyDaysRoutine(
    rrule: string,
    localTime: string,
    tzid = "UTC",
    createdAt = new Date("2026-10-29T12:00:00Z"),
  ): Promise<Routine> {
    const id = await repo.create({
      name: "every-n-days",
      trigger: { type: "schedule", tzid, tzMode: "fixed", localTime, rrule },
      actionName: "noop",
      args: {},
      enabled: true,
    });
    const row = await repo.findById(id);
    return buildRoutine({ id, trigger: row!.trigger as Trigger, createdAt });
  }

  it("every two days: a fire that throws does not fire again on the off day", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: false });
    try {
      rs.setSystemTime(new Date("2026-10-30T23:59:00Z"));
      const routine = await everyDaysRoutine("FREQ=DAILY;INTERVAL=2", "00:00");
      const fire = rs.fn(async () => {});
      fire.mockRejectedValueOnce(new Error("disk I/O error"));
      await provider.activate(routine, fire);

      rs.setSystemTime(new Date("2026-10-31T00:00:01Z"));
      await jobFor(provider, routine.id).trigger();
      expect(fire).toHaveBeenCalledTimes(1);
      expect((await repo.findById(routine.id))!.nextRunAt!.toISOString()).toBe(
        "2026-11-02T00:00:00.000Z",
      );

      rs.setSystemTime(new Date("2026-11-01T00:00:01Z"));
      await jobFor(provider, routine.id).trigger();
      expect(fire).toHaveBeenCalledTimes(1);

      rs.setSystemTime(new Date("2026-11-02T00:00:01Z"));
      await jobFor(provider, routine.id).trigger();
      expect(fire).toHaveBeenCalledTimes(2);
    } finally {
      rs.useRealTimers();
    }
  });

  it("every two days: a fire still running at the next wake does not fire on the off day", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: false });
    try {
      rs.setSystemTime(new Date("2026-10-30T23:59:00Z"));
      const routine = await everyDaysRoutine("FREQ=DAILY;INTERVAL=2", "00:00");
      let finish = () => {};
      const fire = rs.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      await provider.activate(routine, fire);

      rs.setSystemTime(new Date("2026-10-31T00:00:01Z"));
      const running = jobFor(provider, routine.id).trigger();
      expect(fire).toHaveBeenCalledTimes(1);

      rs.setSystemTime(new Date("2026-11-01T00:00:01Z"));
      await jobFor(provider, routine.id).trigger();
      expect(fire).toHaveBeenCalledTimes(1);

      finish();
      await running;
      expect((await repo.findById(routine.id))!.nextRunAt!.toISOString()).toBe(
        "2026-11-02T00:00:00.000Z",
      );
    } finally {
      rs.useRealTimers();
    }
  });

  it("every three days: keeps an occurrence on a fall-back day east of UTC", async () => {
    // Sydney falls back at 03:00 on 2027-04-04, and Apr 4 is an occurrence
    // (456 days after Jan 3 2026). A jump that lands after 00:30 that day
    // would skip to Apr 7.
    rs.useFakeTimers({ shouldAdvanceTime: false });
    try {
      rs.setSystemTime(new Date("2027-03-31T13:31:00Z")); // Apr 1, 00:31 AEDT
      const routine = await everyDaysRoutine(
        "FREQ=DAILY;INTERVAL=3",
        "00:30",
        "Australia/Sydney",
        new Date("2026-01-03T01:00:00Z"),
      );
      await provider.activate(routine, async () => {});
      expect((await repo.findById(routine.id))!.nextRunAt!.toISOString()).toBe(
        "2027-04-03T13:30:00.000Z",
      );
    } finally {
      rs.useRealTimers();
    }
  });

  it("runs each of a day's times once on the days the clocks change", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: false });
    try {
      // Los Angeles springs forward at 02:00 on 2026-03-08 and falls back at
      // 02:00 on 2026-11-01, so 02:00 is missing once and 01:00 comes twice.
      for (const [day, runs] of [
        ["2026-03-08T08:30:00Z", ["2026-03-08T09:00:00.000Z", "2026-03-08T10:00:00.000Z"]],
        ["2026-11-01T07:30:00Z", ["2026-11-01T08:00:00.000Z", "2026-11-01T10:00:00.000Z"]],
      ] as const) {
        rs.setSystemTime(new Date(day));
        const fired: string[] = [];
        const routine = buildRoutine({
          trigger: {
            type: "schedule",
            tzid: "America/Los_Angeles",
            tzMode: "fixed",
            localTime: "01:00",
            rrule: "FREQ=DAILY;BYHOUR=1,2",
          },
        });
        await provider.activate(routine, async () => {
          fired.push(new Date().toISOString());
        });
        await rs.advanceTimersByTimeAsync(12 * 3_600_000);
        expect(fired).toEqual(runs);
      }
    } finally {
      rs.useRealTimers();
    }
  });

  // Node can run a timer up to a millisecond early. Croner then sets the timer
  // again, and the due time passes while it does. #2100: a one-off never fired,
  // and a daily routine waited for the next day.
  it.each([
    ["one-off", { date: "2026-12-01" }],
    ["daily", { rrule: "FREQ=DAILY" }],
  ])("%s: fires once when its timer runs a moment early", async (_name, when) => {
    const due = Date.parse("2026-12-01T15:39:00Z");
    // The clock read, counted from the early wake, that first sees the due time.
    for (let crossing = 2; crossing <= 8; crossing++) {
      rs.useFakeTimers({ shouldAdvanceTime: false });
      rs.setSystemTime(due - 60_000);
      const id = await repo.create({
        name: "early",
        trigger: { type: "schedule", tzid: "UTC", tzMode: "fixed", localTime: "15:39", ...when },
        actionName: "noop",
        args: {},
        enabled: true,
      });
      const row = await repo.findById(id);
      const fire = rs.fn(async () => {});
      // Run the first timer 1 ms early, with a clock that moves on as it is read.
      const setTimer = globalThis.setTimeout;
      let wake: (() => void) | undefined;
      globalThis.setTimeout = ((run: () => void) => {
        wake = run;
        return 0;
      }) as unknown as typeof setTimeout;
      try {
        await provider.activate(buildRoutine({ id, trigger: row!.trigger as Trigger }), fire);
      } finally {
        globalThis.setTimeout = setTimer;
      }
      rs.setSystemTime(due - 1);
      const FakeDate = globalThis.Date;
      let reads = 0;
      const read = () => (++reads >= crossing ? due + 1 : due - 1);
      globalThis.Date = class extends FakeDate {
        constructor(...args: [] | [number]) {
          super(...((args.length ? args : [read()]) as [number]));
        }
        static override now = read;
        static override [Symbol.hasInstance](value: unknown) {
          return value instanceof FakeDate;
        }
      } as unknown as DateConstructor;
      try {
        wake!();
      } finally {
        globalThis.Date = FakeDate;
      }
      try {
        await rs.advanceTimersByTimeAsync(3_600_000);
        expect(fire, `crossing at read ${crossing}`).toHaveBeenCalledTimes(1);
      } finally {
        provider.deactivate(id);
        rs.useRealTimers();
      }
    }
  });

  it("every 100,000 days: stores the next run 100,000 days after the start day", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: false });
    try {
      rs.setSystemTime(new Date("2026-10-30T12:00:00Z"));
      const routine = await everyDaysRoutine("FREQ=DAILY;INTERVAL=100000", "09:00");
      await provider.activate(routine, async () => {});
      const expected = new Date(Date.UTC(2026, 9, 29 + 100_000, 9));
      expect((await repo.findById(routine.id))!.nextRunAt!.toISOString()).toBe(
        expected.toISOString(),
      );
    } finally {
      rs.useRealTimers();
    }
  });

  it("dated one-off: fires at the specified date+time, consumes, drops job", async () => {
    // activate() schedules a single Cron(Date,...) fire; manual trigger() invokes the callback, which records the fire
    // and marks the routine consumed.
    rs.useFakeTimers({ shouldAdvanceTime: false });
    try {
      rs.setSystemTime(new Date("2099-12-30T00:00:00Z"));
      const id = await repo.create({
        name: "dated-one-off",
        trigger: {
          type: "schedule",
          tzid: "UTC",
          // Pin to UTC so the asserted fire instant is host-zone-independent.
          tzMode: "fixed",
          localTime: "10:00",
          date: "2099-12-31",
        },
        actionName: "noop",
        args: {},
        enabled: true,
      });
      const row = await repo.findById(id);
      const routine = buildRoutine({ id, trigger: row!.trigger as Trigger });

      const firedPayloads: Record<string, unknown>[] = [];
      await provider.activate(routine, async (p) => {
        firedPayloads.push(p);
      });
      expect(provider.isActive(id)).toBe(true);

      // nextRunAt was committed to the dated instant
      const afterActivate = await repo.findById(id);
      expect(afterActivate!.nextRunAt!.toISOString()).toBe("2099-12-31T10:00:00.000Z");

      await jobFor(provider, id).trigger();

      expect(firedPayloads).toHaveLength(1);
      const after = await repo.findById(id);
      expect(after?.enabled).toBe(false);
      expect(after?.nextRunAt).toBeNull();
      expect(provider.isActive(id)).toBe(false);
    } finally {
      rs.useRealTimers();
    }
  });

  it("floating: resolves the cron timezone from the guardian resolver, ignoring the stored tzid", async () => {
    // The stored tzid is a stale snapshot; a floating routine must fire in the
    // guardian's *current* zone. Inject a resolver returning a zone
    // that differs from the snapshot and assert the croner job uses it.
    const floatingProvider = new ScheduleTriggerProvider(repo, async () => "America/New_York");
    const id = await repo.create({
      name: "floating",
      trigger: {
        type: "schedule",
        tzid: "UTC", // snapshot — should be ignored
        tzMode: "floating",
        localTime: "09:00",
        rrule: "FREQ=DAILY",
      },
      actionName: "noop",
      args: {},
      enabled: true,
    });
    const row = await repo.findById(id);
    const routine = buildRoutine({ id, trigger: row!.trigger as Trigger });

    await floatingProvider.activate(routine, async () => {});
    try {
      const job = jobFor(floatingProvider, id) as unknown as { options: { timezone?: string } };
      expect(job.options.timezone).toBe("America/New_York");
    } finally {
      floatingProvider.stop();
    }
  });

  it("explicit fixed: pins the literal tzid, ignoring the guardian resolver", async () => {
    const floatingProvider = new ScheduleTriggerProvider(repo, async () => "America/New_York");
    const id = await repo.create({
      name: "fixed",
      // tzMode: "fixed" is the explicit absolute-zone choice — fire in Tokyo
      // regardless of where the guardian currently is.
      trigger: {
        type: "schedule",
        tzid: "Asia/Tokyo",
        tzMode: "fixed",
        localTime: "09:00",
        rrule: "FREQ=DAILY",
      },
      actionName: "noop",
      args: {},
      enabled: true,
    });
    const row = await repo.findById(id);
    const routine = buildRoutine({ id, trigger: row!.trigger as Trigger });

    await floatingProvider.activate(routine, async () => {});
    try {
      const job = jobFor(floatingProvider, id) as unknown as { options: { timezone?: string } };
      expect(job.options.timezone).toBe("Asia/Tokyo");
    } finally {
      floatingProvider.stop();
    }
  });

  it("deactivate stops the cron job AND drops it from the active set", async () => {
    const id = await repo.create({
      name: "stop-me",
      trigger: {
        type: "schedule",
        tzid: "UTC",
        tzMode: "fixed",
        localTime: "09:00",
        rrule: "FREQ=DAILY",
      },
      actionName: "noop",
      args: {},
      enabled: true,
    });
    const row = await repo.findById(id);
    const routine = buildRoutine({ id, trigger: row!.trigger as Trigger });

    await provider.activate(routine, async () => {});
    expect(provider.isActive(id)).toBe(true);
    // Hold a reference to the underlying cron job so we can prove it was
    // actually stopped — not just removed from the map.
    const job = jobFor(provider, id);
    expect(job.isStopped()).toBe(false);

    provider.deactivate(id);
    expect(provider.isActive(id)).toBe(false);
    expect(job.isStopped()).toBe(true);
  });

  // Timers inherit the ALS context they are created in, so a routine
  // activated from an /api request must construct its cron jobs outside the
  // request's session-actor scope or every autonomous fire is attributed to
  // that session. A mocked Cron captures the ambient actor at construction —
  // the moment the real croner registers its timer.
  it("constructs cron jobs outside the ambient session-actor scope (both branches)", async () => {
    // rs.resetModules gives the re-imported provider a FRESH session-actor
    // module (fresh ALS instance), so the scope must be entered and observed
    // through that same fresh module — not this file's top-level import.
    const capturedAtConstruction: Promise<SessionActor | undefined>[] = [];
    rs.resetModules();
    const freshSessionActor = await import("../access/session-actor.js");
    rs.doMock("croner", () => ({
      Cron: class {
        constructor() {
          capturedAtConstruction.push(freshSessionActor.currentSessionActor());
        }
        nextRun() {
          return new Date(Date.now() + 60_000);
        }
        stop() {}
        isStopped() {
          return true;
        }
      },
    }));
    try {
      const { ScheduleTriggerProvider: MockedProvider } = await import(
        "./schedule-trigger-provider.js"
      );
      const { runWithSessionActor, currentSessionActor } = freshSessionActor;
      const mocked = new MockedProvider(repo);
      const actor: SessionActor = { kind: "guardian", userId: "seat-1", via: "cookie" };
      const triggers: Trigger[] = [
        // dated one-off, recurring — one per Cron construction
        { type: "schedule", tzid: "UTC", tzMode: "fixed", localTime: "09:00", date: "2099-01-02" },
        { type: "schedule", tzid: "UTC", tzMode: "fixed", localTime: "09:00", rrule: "FREQ=DAILY" },
      ];

      await runWithSessionActor(actor, async () => {
        expect(await currentSessionActor()).toEqual(actor);
        for (const [i, trigger] of triggers.entries()) {
          await mocked.activate(buildRoutine({ id: `r-actor-${i}`, trigger }), async () => {});
        }
      });

      expect(capturedAtConstruction).toHaveLength(2);
      for (const captured of capturedAtConstruction) {
        expect(await captured).toBeUndefined();
      }
      mocked.stop();
    } finally {
      rs.doUnmock("croner");
      rs.resetModules();
    }
  });
});

describe("nextDateForLocalTime", () => {
  it("rolls to tomorrow when today's time is only seconds away", () => {
    const now = new Date("2026-06-23T08:59:58Z");
    expect(nextDateForLocalTime("09:00", "UTC", now)).toBe("2026-06-24");
    expect(nextDateForLocalTime("09:01", "UTC", now)).toBe("2026-06-23");
  });
});

describe("daysToOccurrence", () => {
  const tz = "America/New_York";
  const ahead = (at: string, anchor: string, interval: number, zone = "UTC") =>
    daysToOccurrence(
      localDayNumber(new Date(at), zone),
      localDayNumber(new Date(anchor), zone),
      interval,
    );

  it("keeps every-other-day parity across the November DST change", () => {
    const anchor = "2026-10-30T13:00:00Z"; // Oct 30, 09:00 EDT
    // Nov 1 is the fall-back day; Nov 3 09:00 is EST.
    expect(ahead("2026-11-01T13:00:00Z", anchor, 2, tz)).toBe(0);
    expect(ahead("2026-11-02T14:00:00Z", anchor, 2, tz)).toBe(1);
    expect(ahead("2026-11-03T14:00:00Z", anchor, 2, tz)).toBe(0);
  });

  it("counts a leap day", () => {
    const anchor = "2028-02-27T09:00:00Z";
    expect(ahead("2028-02-29T09:00:00Z", anchor, 2)).toBe(0);
    expect(ahead("2028-03-01T09:00:00Z", anchor, 2)).toBe(1);
    expect(ahead("2028-03-02T09:00:00Z", anchor, 3)).toBe(2);
    expect(ahead("2028-03-01T09:00:00Z", anchor, 3)).toBe(0);
  });

  it("treats days before the anchor by the same spacing", () => {
    const anchor = "2026-10-29T12:00:00Z";
    expect(ahead("2026-10-27T00:00:00Z", anchor, 2)).toBe(0);
    expect(ahead("2026-10-28T00:00:00Z", anchor, 2)).toBe(1);
    expect(ahead("2026-10-28T00:00:00Z", anchor, 5)).toBe(1);
  });
});
