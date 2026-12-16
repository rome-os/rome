import { afterEach, describe, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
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
  return { schedules, routines, values, active, legacy };
}

describe("brief schedule migration", () => {
  it("saves paused digest choices before disabling their old synchronization", async () => {
    const s = setup();
    const old = await s.legacy("09:00", false);
    await s.legacy("18:00");
    const state = await s.schedules.prepare([{ owner: "guardian", existing: true }]);
    expect(state.owners.guardian?.phase).toBe("planned");
    expect(managedBriefOwners(state).oldKeys.has("concierge-digest:09:00")).toBe(true);
    expect((await s.routines.findById(old))?.enabled).toBe(false);
    await s.schedules.apply();
    expect((await s.routines.findByKey(briefRoutineKey("guardian", "morning")))?.enabled).toBe(
      false,
    );
    expect((await s.routines.findByKey(briefRoutineKey("guardian", "evening")))?.enabled).toBe(
      true,
    );
    expect(await s.routines.findById(old)).toBeNull();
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
    expect((await s.routines.findByKey(briefRoutineKey("guardian", "evening")))?.enabled).toBe(
      false,
    );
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
  it("keeps unknown legacy off but gives positively new accounts two default briefs", async () => {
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
    await s.schedules.configure("guardian", "all", false);
    await s.schedules.apply();
    expect((await s.routines.findByKey(briefRoutineKey("guardian", "morning")))?.enabled).toBe(
      false,
    );
    expect((await s.routines.findByKey(briefRoutineKey("guardian", "evening")))?.enabled).toBe(
      false,
    );
    await s.schedules.configure("guardian", "evening", true, "19:00");
    expect(
      (await s.routines.findByKey(briefRoutineKey("guardian", "evening")))?.trigger,
    ).toMatchObject({ localTime: "19:00" });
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
  await s.schedules.configure("guardian", "all", false);
  for (const id of [first, second, third])
    expect((await s.routines.findById(id))?.enabled).toBe(false);
});
