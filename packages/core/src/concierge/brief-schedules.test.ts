import { afterEach, describe, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import { ConciergeBriefSchedules, BRIEF_SETTINGS_KEY, briefRoutineKey } from "./brief-schedules.js";

const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});
function setup() {
  const test = createTestDb();
  closes.push(test.close);
  const routines = new RoutinesRepository(test.db);
  const routineRuns = new RoutineRunsRepository(test.db);
  const values = new Map<string, unknown>();
  const active = new Set<string>();
  const schedules = new ConciergeBriefSchedules({
    settings: {
      get: (async (key: string) => values.get(key) ?? null) as never,
      set: async (key, value) => {
        values.set(key, value);
      },
    },
    routines,
    routineRuns,
    engine: {
      activate: async (routine) => {
        active.add(routine.id);
      },
      deactivate: async (id) => {
        active.delete(id);
      },
    },
    timezone: async () => "America/Los_Angeles",
    ownerOfChat: async () => "guardian",
    now: () => 100,
  });
  const digest = (time: string, enabled = true, extra: Record<string, unknown> = {}) =>
    routines.create({
      name: "Digest",
      key: `concierge-digest:${time}`,
      actionName: "core:concierge_digest",
      args: {},
      enabled,
      createdBy: { kind: "guardian", userId: "test-guardian", via: "loopback" },
      chatId: null,
      trigger: {
        type: "schedule",
        localTime: time,
        rrule: "FREQ=DAILY",
        tzid: "America/Los_Angeles",
        tzMode: "floating",
        ...extra,
      },
    });
  return { schedules, routines, routineRuns, values, active, digest };
}

describe("brief schedule migration", () => {
  it("does not reenable a brief paused after migration on restart or reconcile", async () => {
    const s = setup();
    await s.digest("09:00");
    await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    const routine = await s.routines.findByKey(briefRoutineKey("guardian", "morning"));
    await s.routines.update(routine!.id, { enabled: false });
    await s.schedules.prepare([{ owner: "guardian", existing: false }]);
    await s.schedules.apply();
    expect((await s.routines.findById(routine!.id))?.enabled).toBe(false);
  });
  it("preserves a single custom time and leaves the other brief paused", async () => {
    const s = setup();
    await s.digest("08:15");
    await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    expect(
      (await s.routines.findByKey(briefRoutineKey("guardian", "morning")))?.trigger,
    ).toMatchObject({ localTime: "08:15" });
    expect(
      (await s.routines.findAll()).filter((row) => row.actionName === "core:concierge_brief"),
    ).toHaveLength(1);
  });
  it("preserves an explicitly pinned timezone", async () => {
    const s = setup();
    await s.digest("08:15", true, { tzid: "Asia/Tokyo", tzMode: "fixed" });
    await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    expect(
      (await s.routines.findByKey(briefRoutineKey("guardian", "morning")))?.trigger,
    ).toMatchObject({ tzid: "Asia/Tokyo", tzMode: "fixed" });
  });
  it("keeps conservative plans paused but enables both times for a default-on plan", async () => {
    const old = setup();
    await old.schedules.prepare([{ owner: "guardian", existing: true }]);
    await old.schedules.apply();
    expect((await old.routines.findByKey(briefRoutineKey("guardian", "morning")))?.enabled).toBe(
      false,
    );
    const fresh = setup();
    await fresh.schedules.prepare([{ owner: "guardian", existing: false }]);
    await fresh.schedules.apply();
    expect((await fresh.routines.findByKey(briefRoutineKey("guardian", "morning")))?.enabled).toBe(
      true,
    );
    expect((await fresh.routines.findByKey(briefRoutineKey("guardian", "evening")))?.enabled).toBe(
      true,
    );
  });
  it("uses routine enabled state for off and does not reactivate it in apply", async () => {
    const s = setup();
    await s.schedules.prepare([{ owner: "guardian", existing: false }]);
    await s.schedules.apply();
    await s.schedules.configure("guardian", false);
    expect((await s.schedules.state())?.owners.guardian).toMatchObject({ pausedByOwner: true });
    await s.schedules.apply();
    expect((await s.routines.findByKey(briefRoutineKey("guardian", "morning")))?.enabled).toBe(
      false,
    );
    expect((await s.routines.findByKey(briefRoutineKey("guardian", "evening")))?.enabled).toBe(
      false,
    );
    await s.schedules.configure("guardian", true, ["09:00", "19:00"]);
    expect((await s.schedules.state())?.owners.guardian).toMatchObject({ pausedByOwner: false });
    expect(
      (await s.routines.findByKey(briefRoutineKey("guardian", "evening")))?.trigger,
    ).toMatchObject({ localTime: "09:00", rrule: "FREQ=DAILY;BYHOUR=9,19" });
  });
});

it("combines exact custom pairs in one enabled routine and preserves a later unified pause", async () => {
  const s = setup();
  await s.digest("08:15");
  await s.digest("19:30");
  await s.schedules.prepare([{ owner: "guardian", existing: true }]);
  await s.schedules.apply();
  expect(await s.schedules.configure("guardian", undefined)).toEqual({
    enabled: true,
    times: ["08:15", "19:30"],
  });
  expect(
    (await s.routines.findAll()).filter((row) => row.actionName === "core:concierge_brief"),
  ).toHaveLength(1);
  await s.schedules.configure("guardian", false);
  await s.schedules.apply();
  expect((await s.routines.findByKey(briefRoutineKey("guardian")))?.enabled).toBe(false);
});
it("migrates actual v1 pauses rather than saved original flags", async () => {
  const s = setup();
  s.values.set(BRIEF_SETTINGS_KEY, {
    version: 1,
    cutoff: 90,
    owners: { guardian: { phase: "active", old: [] } },
  });
  for (const [slot, time] of [
    ["morning", "09:00"],
    ["evening", "18:00"],
  ]) {
    await s.routines.create({
      name: slot!,
      key: `concierge-brief:${slot}`,
      actionName: "core:concierge_brief",
      args: { owner: "guardian", slot },
      enabled: false,
      trigger: {
        type: "schedule",
        localTime: time,
        rrule: "FREQ=DAILY",
        tzid: "America/Los_Angeles",
        tzMode: "floating",
      },
    });
  }
  await s.schedules.prepare([{ owner: "guardian", existing: false }]);
  await s.schedules.apply();
  expect(await s.schedules.configure("guardian", undefined)).toEqual({
    enabled: false,
    times: ["09:00", "18:00"],
  });
  expect(
    (await s.routines.findAll()).filter((row) => row.actionName === "core:concierge_brief"),
  ).toHaveLength(1);
});
it("makes a non-guardian's routine only when they turn briefs on", async () => {
  const s = setup();
  await s.schedules.prepare([{ owner: "guardian", existing: true }]);
  await s.schedules.apply();
  expect(await s.schedules.configure("visitor:ann", false)).toEqual({ enabled: false, times: [] });
  await expect(s.schedules.configure("visitor:ann", undefined, ["08:00"])).rejects.toThrow(
    "enabled: true",
  );
  expect(await s.routines.findByKey(briefRoutineKey("visitor:ann"))).toBeNull();
  expect((await s.schedules.state())?.owners["visitor:ann"]).toBeUndefined();
  expect(await s.schedules.configure("visitor:ann", true, ["08:00"])).toEqual({
    enabled: true,
    times: ["08:00"],
  });
  const row = await s.routines.findByKey(briefRoutineKey("visitor:ann"));
  expect(row).toMatchObject({ enabled: true, args: { owner: "visitor:ann" } });
  expect(s.active.has(row!.id)).toBe(true);
  // Once made, pausing keeps the routine and its times.
  expect(await s.schedules.configure("visitor:ann", false)).toEqual({
    enabled: false,
    times: ["08:00"],
  });
});
it("removes, once, paused default routines of people who never turned briefs on", async () => {
  const s = setup();
  await s.schedules.prepare([
    { owner: "guardian", existing: true },
    { owner: "visitor:unused", existing: true },
    { owner: "visitor:chose", existing: true },
    { owner: "visitor:on", existing: true },
    { owner: "visitor:ran", existing: true },
  ]);
  await s.schedules.apply();
  await s.schedules.configure("visitor:chose", false, ["07:00", "19:00"]);
  await s.schedules.configure("visitor:on", true);
  // On once at the default times, ran, then paused: its run history stays.
  await s.schedules.configure("visitor:ran", true);
  const ran = await s.routines.findByKey(briefRoutineKey("visitor:ran"));
  await s.routineRuns.create({ routineId: ran!.id, executionId: "x", status: "success" });
  await s.schedules.configure("visitor:ran", false);
  await s.routines.create({
    name: "Digest",
    key: "concierge-digest:visitor:09:00",
    actionName: "core:concierge_digest",
    args: {},
    enabled: false,
    chatId: null,
    createdBy: { kind: "visitor", accountId: "old", email: "old" },
    trigger: {
      type: "schedule",
      localTime: "09:00",
      rrule: "FREQ=DAILY",
      tzid: "America/Los_Angeles",
      tzMode: "fixed",
    },
  });
  await s.schedules.prepare([{ owner: "visitor:old", existing: true }]);
  await s.schedules.apply();
  // As if written before this release.
  const state = (await s.schedules.state())!;
  delete state.unusedBriefsRemoved;
  s.values.set(BRIEF_SETTINGS_KEY, state);

  await s.schedules.prepare([{ owner: "guardian", existing: true }]);
  expect(await s.routines.findByKey(briefRoutineKey("visitor:unused"))).toBeNull();
  const owners = (await s.schedules.state())!.owners;
  expect(owners["visitor:unused"]).toBeUndefined();
  for (const owner of ["guardian", "visitor:chose", "visitor:on", "visitor:ran", "visitor:old"]) {
    expect(owners[owner]).toBeDefined();
    expect(await s.routines.findByKey(briefRoutineKey(owner))).not.toBeNull();
  }
  expect((await s.schedules.state())?.unusedBriefsRemoved).toBe(true);

  // Never again: a routine paused later stays.
  await s.schedules.configure("visitor:on", false);
  await s.schedules.prepare([{ owner: "guardian", existing: true }]);
  expect(await s.routines.findByKey(briefRoutineKey("visitor:on"))).not.toBeNull();
  expect(await s.schedules.configure("visitor:unused", true)).toEqual({
    enabled: true,
    times: ["09:00", "18:00"],
  });
});
it("rezones owner-bound fixed schedules without enabling them or moving explicit pinned zones", async () => {
  const s = setup();
  await s.schedules.prepare([{ owner: "visitor:new", existing: false }]);
  await s.schedules.apply();
  await s.schedules.configure("visitor:new", false);
  await s.schedules.rezone("visitor:new", "Europe/London");
  const row = await s.routines.findByKey(briefRoutineKey("visitor:new"));
  expect(row).toMatchObject({ enabled: false, trigger: { tzid: "Europe/London" } });
  await s.routines.update(row!.id, {
    trigger: {
      ...(row!.trigger as import("../routines/types.js").ScheduleTrigger),
      tzid: "Asia/Tokyo",
    },
  });
  await s.schedules.rezone("visitor:new", "Europe/Paris");
  expect((await s.routines.findById(row!.id))?.trigger).toMatchObject({ tzid: "Asia/Tokyo" });
});

it("rejects evening-only configuration instead of silently losing overnight candidates", async () => {
  const s = setup();
  await s.schedules.prepare([{ owner: "guardian", existing: false }]);
  await s.schedules.apply();
  await expect(s.schedules.configure("guardian", true, ["18:00"])).rejects.toThrow();
  expect(await s.schedules.configure("guardian", undefined)).toEqual({
    enabled: true,
    times: ["09:00", "18:00"],
  });
});
it("rezones system-fixed visitor digests while preserving a different explicitly pinned zone", async () => {
  const s = setup();
  await s.routines.create({
    name: "Visitor digest",
    key: "concierge-digest:visitor:09:00",
    actionName: "core:concierge_digest",
    args: {},
    enabled: true,
    chatId: null,
    createdBy: { kind: "visitor", accountId: "ann", email: "ann" },
    trigger: {
      type: "schedule",
      tzMode: "fixed",
      tzid: "America/Los_Angeles",
      localTime: "09:00",
      rrule: "FREQ=DAILY",
    },
  });

  await s.schedules.prepare([{ owner: "visitor:ann", existing: true }]);
  await s.schedules.apply();
  await s.schedules.rezone("visitor:ann", "Europe/London");
  expect((await s.routines.findByKey(briefRoutineKey("visitor:ann")))?.trigger).toMatchObject({
    tzid: "Europe/London",
  });
  await s.schedules.rezone("visitor:ann", "Europe/Paris");
  expect((await s.routines.findByKey(briefRoutineKey("visitor:ann")))?.trigger).toMatchObject({
    tzid: "Europe/Paris",
  });
  const deleted = await s.routines.findByKey(briefRoutineKey("visitor:ann"));
  await s.routines.deleteIfNoActiveRuns(deleted!.id);
  await s.schedules.configure("visitor:ann", true);
  expect((await s.routines.findByKey(briefRoutineKey("visitor:ann")))?.trigger).toMatchObject({
    tzid: "Europe/Paris",
  });
});

it("recreates a deleted brief only on an explicit configure request and keeps its last chosen times", async () => {
  const s = setup();
  await s.schedules.prepare([{ owner: "guardian", existing: false }]);
  await s.schedules.apply();
  await s.schedules.configure("guardian", false, ["07:30", "18:30"]);
  const old = await s.routines.findByKey(briefRoutineKey("guardian"));
  await s.routines.deleteIfNoActiveRuns(old!.id);
  await s.schedules.apply();
  expect(await s.routines.findByKey(briefRoutineKey("guardian"))).toBeNull();
  expect(await s.schedules.configure("guardian", true)).toEqual({
    enabled: true,
    times: ["07:30", "18:30"],
  });
});

describe("a digest whose times fit no brief", () => {
  const daily = async (s: ReturnType<typeof setup>, owner = "guardian") => {
    const row = await s.routines.findByKey(briefRoutineKey(owner));
    return { enabled: row?.enabled, trigger: row?.trigger };
  };
  const digestsLeft = async (s: ReturnType<typeof setup>) =>
    (await s.routines.findAll()).filter((row) => row.key?.startsWith("concierge-digest:"));

  it.each([
    { name: "more than two a day", on: ["08:00", "13:00", "18:30"], times: ["08:00", "18:30"] },
    { name: "only an evening", on: ["18:00"], times: ["09:00", "18:00"] },
    { name: "two in one morning", on: ["07:15", "10:00"], times: ["07:15"] },
    { name: "two in one evening", on: ["13:00", "20:00"], times: ["09:00", "20:00"] },
    {
      name: "an evening beside a paused time",
      on: ["18:00"],
      off: ["08:00"],
      times: ["09:00", "18:00"],
    },
  ])("moves $name to the nearest brief times", async ({ on, off = [], times }) => {
    const s = setup();
    for (const time of on) await s.digest(time);
    for (const time of off) await s.digest(time, false);
    const state = await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    expect(state.owners.guardian).toMatchObject({ times, enabled: true, timesChanged: true });
    await s.schedules.apply();
    expect(await s.schedules.configure("guardian", undefined)).toEqual({ enabled: true, times });
    expect((await daily(s)).trigger).toMatchObject({ tzMode: "floating" });
    expect(await digestsLeft(s)).toEqual([]);
    const brief = await s.routines.findByKey(briefRoutineKey("guardian"));
    expect([...s.active]).toEqual([brief!.id]);
  });

  it.each([
    { rrule: "FREQ=WEEKLY;BYDAY=MO" },
    { rrule: "FREQ=WEEKLY;BYDAY=MO", localTime: "8:00" },
    { rrule: "FREQ=DAILY;INTERVAL=2" },
    { rrule: "FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR" },
  ])("makes a schedule that is not every day a daily one: $rrule", async (rule) => {
    const s = setup();
    await s.digest("08:00", true, rule);
    const state = await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    expect(state.owners.guardian).toMatchObject({ times: ["08:00"], timesChanged: true });
    expect(await daily(s)).toMatchObject({
      enabled: true,
      trigger: { rrule: "FREQ=DAILY;BYHOUR=8" },
    });
  });

  it("keeps the zone of a schedule that is not daily", async () => {
    const s = setup();
    await s.digest("08:00", true, {
      rrule: "FREQ=WEEKLY;BYDAY=MO",
      tzid: "Asia/Tokyo",
      tzMode: "fixed",
    });
    await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    expect((await daily(s)).trigger).toMatchObject({
      tzid: "Asia/Tokyo",
      tzMode: "fixed",
      rrule: "FREQ=DAILY;BYHOUR=8",
    });
  });

  it("moves a visitor's old zone to the one they are in now, and on from there", async () => {
    const s = setup();
    await s.routines.create({
      name: "Digest",
      key: "concierge-digest:visitor:08:00",
      actionName: "core:concierge_digest",
      args: {},
      enabled: true,
      chatId: null,
      createdBy: { owner: "visitor:ann" },
      trigger: {
        type: "schedule",
        localTime: "08:00",
        rrule: "FREQ=DAILY",
        tzid: "Asia/Tokyo",
        tzMode: "fixed",
      },
    });
    await s.schedules.prepare([]);
    await s.schedules.apply();
    expect((await daily(s, "visitor:ann")).trigger).toMatchObject({ tzid: "America/Los_Angeles" });
    await s.schedules.rezone("visitor:ann", "Europe/London");
    expect((await daily(s, "visitor:ann")).trigger).toMatchObject({ tzid: "Europe/London" });
  });

  it("passes over a digest that runs at no time of day", async () => {
    const manual = { type: "manual" } as const;
    const alone = setup();
    await alone.routines.update(await alone.digest("09:00"), { trigger: manual });
    await alone.schedules.prepare([{ owner: "guardian", existing: false }]);
    await alone.schedules.apply();
    expect((await daily(alone)).enabled).toBe(false);
    expect(await digestsLeft(alone)).toEqual([]);

    const beside = setup();
    await beside.routines.update(await beside.digest("09:00"), { trigger: manual });
    await beside.digest("07:30");
    const state = await beside.schedules.prepare([]);
    expect(state.owners.guardian).toMatchObject({ times: ["07:30"], enabled: true });
  });

  it("does not count the zone of a paused time", async () => {
    const s = setup();
    await s.digest("08:00", true, { tzid: "Asia/Tokyo", tzMode: "fixed" });
    await s.digest("18:00", false, { tzid: "UTC", tzMode: "fixed" });
    const state = await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    expect(state.owners.guardian!.timesChanged).toBeUndefined();
    expect((await daily(s)).trigger).toMatchObject({ localTime: "08:00", tzid: "Asia/Tokyo" });
  });

  it("reads every time of a rule with several hours", async () => {
    const s = setup();
    await s.digest("08:00", true, { rrule: "FREQ=DAILY;BYHOUR=8,18" });
    const state = await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    expect(state.owners.guardian).toMatchObject({ times: ["08:00", "18:00"] });
    expect(state.owners.guardian!.timesChanged).toBeUndefined();
  });

  it("turns on a brief an earlier build left paused at an evening time alone", async () => {
    const s = setup();
    await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    const row = await s.routines.findByKey(briefRoutineKey("guardian"));
    await s.routines.update(row!.id, {
      trigger: {
        ...(row!.trigger as import("../routines/types.js").ScheduleTrigger),
        localTime: "18:00",
        rrule: "FREQ=DAILY;BYHOUR=18",
      },
    });
    expect(await s.schedules.configure("guardian", undefined)).toMatchObject({ times: ["18:00"] });
    expect(await s.schedules.configure("guardian", true)).toEqual({
      enabled: true,
      times: ["09:00", "18:00"],
    });
  });

  it("leaves another action's routine alone, whatever its key", async () => {
    const s = setup();
    const id = await s.routines.create({
      name: "Mine",
      key: "concierge-digest:09:00",
      actionName: "system:summon",
      args: {},
      enabled: true,
      createdBy: { kind: "guardian", userId: "test-guardian", via: "loopback" },
      chatId: null,
      trigger: {
        type: "schedule",
        localTime: "09:00",
        rrule: "FREQ=DAILY",
        tzid: "UTC",
        tzMode: "fixed",
      },
    });
    for (let boot = 0; boot < 2; boot++) {
      const state = await s.schedules.prepare([{ owner: "guardian", existing: true }]);
      await s.schedules.apply();
      expect(state.owners.guardian!.old).toEqual([]);
    }
    expect(await s.routines.findById(id)).toMatchObject({ enabled: true });
  });

  it("reads times of different zones in the owner's own", async () => {
    const s = setup();
    await s.digest("08:00", true, { tzid: "Asia/Tokyo", tzMode: "fixed" });
    await s.digest("18:00");
    const state = await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    expect(state.owners.guardian).toMatchObject({ times: ["08:00", "18:00"], timesChanged: true });
    expect((await daily(s)).trigger).toMatchObject({
      tzid: "America/Los_Angeles",
      tzMode: "floating",
    });
  });

  it("keeps a paused one paused, and can turn it on", async () => {
    const s = setup();
    await s.digest("18:00", false);
    await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    expect((await daily(s)).enabled).toBe(false);
    expect(s.active.size).toBe(0);
    expect(await s.schedules.configure("guardian", true)).toEqual({
      enabled: true,
      times: ["09:00", "18:00"],
    });
  });

  /** As an earlier build stored an owner it kept on the digest. */
  const keptOnDigest = async (s: ReturnType<typeof setup>, owners: Record<string, string[]>) => {
    const rows = await s.routines.findAll();
    s.values.set(BRIEF_SETTINGS_KEY, {
      version: 2,
      cutoff: 90,
      unusedBriefsRemoved: true,
      owners: Object.fromEntries(
        Object.entries(owners).map(([owner, ids]) => [
          owner,
          {
            phase: "legacy",
            times: ["09:00", "18:00"],
            enabled: false,
            ownerZone: "America/Los_Angeles",
            old: rows
              .filter((row) => ids.includes(row.id))
              // The saved copy is older than the routine, which its owner paused since.
              .map((row) => ({ id: row.id, key: row.key, enabled: true, trigger: row.trigger })),
          },
        ]),
      ),
    });
  };

  it("moves an owner an earlier build kept on the digest, as their routines stand now", async () => {
    const s = setup();
    const on = [await s.digest("08:00"), await s.digest("13:00"), await s.digest("18:30")];
    const visitor = await s.routines.create({
      name: "Digest",
      key: "concierge-digest:visitor:18:00",
      actionName: "core:concierge_digest",
      args: { owner: "visitor:ann" },
      enabled: false,
      chatId: null,
      createdBy: { owner: "visitor:ann" },
      trigger: {
        type: "schedule",
        localTime: "18:00",
        rrule: "FREQ=DAILY",
        tzid: "Europe/London",
        tzMode: "fixed",
      },
    });
    await keptOnDigest(s, { guardian: on, "visitor:ann": [visitor] });
    await s.schedules.prepare([{ owner: "guardian", existing: false }]);
    await s.schedules.apply();
    expect((await s.schedules.state())?.owners).toMatchObject({
      guardian: { phase: "active", times: ["08:00", "18:30"], enabled: true },
      "visitor:ann": { phase: "active", times: ["09:00", "18:00"], enabled: false },
    });
    expect((await daily(s, "visitor:ann")).enabled).toBe(false);
    expect(await digestsLeft(s)).toEqual([]);
    // The next boot changes nothing.
    const after = structuredClone(await s.schedules.state());
    await s.schedules.prepare([{ owner: "guardian", existing: false }]);
    await s.schedules.apply();
    expect(await s.schedules.state()).toEqual(after);
  });

  it("turns nothing on for an owner who deleted the digest an earlier build kept", async () => {
    const s = setup();
    await keptOnDigest(s, { guardian: [], "visitor:ann": [] });
    await s.schedules.prepare([{ owner: "guardian", existing: false }]);
    await s.schedules.apply();
    expect((await daily(s)).enabled).toBe(false);
    expect((await s.schedules.state())?.owners["visitor:ann"]).toBeUndefined();
    expect(s.active.size).toBe(0);
  });

  it("removes a digest whose owner is unknown", async () => {
    const s = setup();
    await s.routines.create({
      name: "Digest",
      key: "concierge-digest:gone:09:00",
      actionName: "core:concierge_digest",
      args: {},
      enabled: true,
      chatId: null,
      createdBy: { kind: "anonymous" },
      trigger: {
        type: "schedule",
        localTime: "09:00",
        rrule: "FREQ=DAILY",
        tzid: "America/Los_Angeles",
        tzMode: "fixed",
      },
    });
    await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    expect(await digestsLeft(s)).toEqual([]);
  });
});
