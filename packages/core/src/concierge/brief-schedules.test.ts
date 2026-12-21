import { afterEach, describe, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import {
  ConciergeBriefSchedules,
  BRIEF_SETTINGS_KEY,
  briefRoutineKey,
  managedBriefOwners,
} from "./brief-schedules.js";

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
  const legacy = (time: string, enabled = true, extra: Record<string, unknown> = {}) =>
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
  return { schedules, routines, routineRuns, values, active, legacy };
}

describe("brief schedule migration", () => {
  it("retains evening-only legacy cadence without reopening a disabled morning", async () => {
    const s = setup();
    const first = await s.legacy("09:00", false);
    const second = await s.legacy("18:00", true);
    const state = await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    expect(state.owners.guardian?.phase).toBe("legacy");
    expect((await s.routines.findById(first))?.enabled).toBe(false);
    expect((await s.routines.findById(second))?.enabled).toBe(true);
    expect(await s.routines.findByKey(briefRoutineKey("guardian"))).toBeNull();
  });
  it("does not reenable a brief paused after migration on restart or reconcile", async () => {
    const s = setup();
    await s.legacy("09:00");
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
    await s.legacy("08:15");
    await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    expect(
      (await s.routines.findByKey(briefRoutineKey("guardian", "morning")))?.trigger,
    ).toMatchObject({ localTime: "08:15" });
    expect(
      (await s.routines.findAll()).filter((row) => row.actionName === "core:concierge_brief"),
    ).toHaveLength(1);
  });
  it("preserves an explicitly pinned legacy timezone", async () => {
    const s = setup();
    await s.legacy("08:15", true, { tzid: "Asia/Tokyo", tzMode: "fixed" });
    await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    expect(
      (await s.routines.findByKey(briefRoutineKey("guardian", "morning")))?.trigger,
    ).toMatchObject({ tzid: "Asia/Tokyo", tzMode: "fixed" });
  });
  it("keeps unsupported legacy frequency intact rather than folding or reenabling it", async () => {
    const s = setup();
    const old = await s.legacy("08:00", true, { rrule: "FREQ=WEEKLY;BYDAY=MO" });
    const state = await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    await s.schedules.apply();
    expect(state.owners.guardian?.phase).toBe("legacy");
    expect((await s.routines.findById(old))?.enabled).toBe(true);
    expect(await s.routines.findByKey(briefRoutineKey("guardian", "morning"))).toBeNull();
    expect(managedBriefOwners(s.values.get(BRIEF_SETTINGS_KEY)).owners.has("guardian")).toBe(false);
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

it("preserves every unsupported custom pause and lets an owner pause them all without choosing a new cadence", async () => {
  const s = setup();
  const first = await s.legacy("08:00", false);
  const second = await s.legacy("10:00", true);
  const third = await s.legacy("18:30", true);
  const state = await s.schedules.prepare([{ owner: "guardian", existing: true }]);
  await s.schedules.apply();
  expect(state.owners.guardian?.phase).toBe("legacy");
  expect(managedBriefOwners(state).oldKeys.size).toBe(3);
  expect((await s.routines.findById(first))?.enabled).toBe(false);
  await s.schedules.configure("guardian", false);
  for (const id of [first, second, third])
    expect((await s.routines.findById(id))?.enabled).toBe(false);
});

it("combines exact custom pairs in one enabled routine and preserves a later unified pause", async () => {
  const s = setup();
  await s.legacy("08:15");
  await s.legacy("19:30");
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
it("rezones system-fixed legacy visitor digests while preserving a different explicitly pinned zone", async () => {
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

it("does not resume an ambiguous paused single-evening migration without a morning choice", async () => {
  const s = setup();
  await s.legacy("18:00", false);
  await s.schedules.prepare([{ owner: "guardian", existing: true }]);
  await s.schedules.apply();
  await expect(s.schedules.configure("guardian", true)).rejects.toThrow("morning occurrence");
  expect((await s.routines.findByKey(briefRoutineKey("guardian")))?.enabled).toBe(false);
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
