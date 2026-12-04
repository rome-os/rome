import { describe, expect, it, rs } from "@rstest/core";
import type { ActionResult, Routine } from "@rome-os/app-runtime";
import {
  DREAM_ROUTINE_NAME,
  LEGACY_DREAM_ROUTINE_NAME,
  ensureDreamRoutine,
  findDreamRoutine,
} from "./dream-routine.js";

type RoutineStub = Pick<
  Routine,
  "id" | "name" | "actionName" | "enabled" | "trigger" | "managedBy"
>;

const CURRENT_RRULE = "FREQ=DAILY;INTERVAL=2";

function routine(
  name: string,
  enabled = true,
  localTime = "04:00",
  rrule = CURRENT_RRULE,
): RoutineStub {
  return {
    id: `${name}-${localTime}${rrule === CURRENT_RRULE ? "" : "-every-3-days"}-id`,
    name,
    actionName: "dream:dream",
    managedBy: "dream",
    enabled,
    trigger: {
      type: "schedule",
      tzid: "UTC",
      tzMode: "floating",
      localTime,
      rrule,
    },
  };
}

function appContext(routines: RoutineStub[], results: Partial<Record<string, ActionResult>> = {}) {
  return {
    listRoutines: rs.fn().mockResolvedValue(routines),
    runAction: rs.fn(async (name: string) => results[name] ?? { status: "ok" }),
  };
}

describe("ensureDreamRoutine", () => {
  it("creates a floating routine that dreams over two days every two days at 04:00", async () => {
    const ctx = appContext([]);

    await expect(ensureDreamRoutine(ctx as never)).resolves.toBe("created");

    expect(ctx.runAction).toHaveBeenCalledTimes(1);
    expect(ctx.runAction).toHaveBeenCalledWith("system:create_routine", {
      name: DREAM_ROUTINE_NAME,
      trigger: {
        type: "schedule",
        tzid: "UTC",
        tzMode: "floating",
        localTime: "04:00",
        rrule: "FREQ=DAILY;INTERVAL=2",
      },
      actionName: "dream:dream",
      args: {},
    });
  });

  it("leaves an existing dream routine alone, enabled or not", async () => {
    const ctx = appContext([routine(DREAM_ROUTINE_NAME, false)]);

    await expect(ensureDreamRoutine(ctx as never)).resolves.toBe("exists");

    expect(ctx.runAction).not.toHaveBeenCalled();
  });

  it("is not satisfied by another routine that runs dream", async () => {
    const ctx = appContext([routine("weekly-dream")]);

    await expect(ensureDreamRoutine(ctx as never)).resolves.toBe("created");
  });

  it("replaces an enabled daily routine, creating the new one first", async () => {
    const ctx = appContext([routine(LEGACY_DREAM_ROUTINE_NAME)]);

    await expect(ensureDreamRoutine(ctx as never)).resolves.toBe("replaced");

    expect(ctx.runAction.mock.calls.map(([name]) => name)).toEqual([
      "system:create_routine",
      "system:delete_routine",
    ]);
    expect(ctx.runAction).toHaveBeenLastCalledWith("system:delete_routine", {
      routineId: `${LEGACY_DREAM_ROUTINE_NAME}-04:00-id`,
    });
  });

  it("keeps a daily routine the guardian turned off, and adds none", async () => {
    const ctx = appContext([routine(LEGACY_DREAM_ROUTINE_NAME, false)]);

    await expect(ensureDreamRoutine(ctx as never)).resolves.toBe("exists");

    expect(ctx.runAction).not.toHaveBeenCalled();
  });

  it("deletes a daily routine a previous start failed to delete", async () => {
    const ctx = appContext([routine(DREAM_ROUTINE_NAME), routine(LEGACY_DREAM_ROUTINE_NAME)]);

    await expect(ensureDreamRoutine(ctx as never)).resolves.toBe("replaced");

    expect(ctx.runAction).toHaveBeenCalledTimes(1);
    expect(ctx.runAction).toHaveBeenCalledWith("system:delete_routine", {
      routineId: `${LEGACY_DREAM_ROUTINE_NAME}-04:00-id`,
    });
  });

  it("throws when the daily routine cannot be deleted yet", async () => {
    const ctx = appContext([routine(LEGACY_DREAM_ROUTINE_NAME)], {
      "system:delete_routine": { status: "error", error: "has 1 active run(s)" },
    });

    await expect(ensureDreamRoutine(ctx as never)).rejects.toThrow("has 1 active run(s)");
    expect(ctx.runAction).toHaveBeenCalledWith("system:create_routine", expect.anything());
  });

  it("moves an enabled dream routine out of the 03:00 upgrade window, creating the new one first", async () => {
    const ctx = appContext([routine(DREAM_ROUTINE_NAME, true, "03:00")]);

    await expect(ensureDreamRoutine(ctx as never)).resolves.toBe("replaced");

    expect(ctx.runAction.mock.calls.map(([name]) => name)).toEqual([
      "system:create_routine",
      "system:delete_routine",
    ]);
    expect(ctx.runAction).toHaveBeenCalledWith(
      "system:create_routine",
      expect.objectContaining({ trigger: expect.objectContaining({ localTime: "04:00" }) }),
    );
    expect(ctx.runAction).toHaveBeenLastCalledWith("system:delete_routine", {
      routineId: `${DREAM_ROUTINE_NAME}-03:00-id`,
    });
  });

  it("replaces an enabled dream routine that runs every three days", async () => {
    const ctx = appContext([routine(DREAM_ROUTINE_NAME, true, "04:00", "FREQ=DAILY;INTERVAL=3")]);

    await expect(ensureDreamRoutine(ctx as never)).resolves.toBe("replaced");

    expect(ctx.runAction).toHaveBeenCalledWith(
      "system:create_routine",
      expect.objectContaining({ trigger: expect.objectContaining({ rrule: CURRENT_RRULE }) }),
    );
    expect(ctx.runAction).toHaveBeenLastCalledWith("system:delete_routine", {
      routineId: `${DREAM_ROUTINE_NAME}-04:00-every-3-days-id`,
    });
  });

  it("replaces a paused 03:00 dream routine with a paused one", async () => {
    const ctx = appContext([routine(DREAM_ROUTINE_NAME, false, "03:00")]);

    await expect(ensureDreamRoutine(ctx as never)).resolves.toBe("replaced");

    expect(ctx.runAction).toHaveBeenCalledWith(
      "system:create_routine",
      expect.objectContaining({
        enabled: false,
        trigger: expect.objectContaining({ localTime: "04:00", rrule: CURRENT_RRULE }),
      }),
    );
    expect(ctx.runAction).toHaveBeenLastCalledWith("system:delete_routine", {
      routineId: `${DREAM_ROUTINE_NAME}-03:00-id`,
    });
  });

  it("leaves a routine named dream that this app does not manage alone", async () => {
    const own = { ...routine(DREAM_ROUTINE_NAME, true, "07:00"), managedBy: undefined };
    const ctx = appContext([own]);

    await expect(ensureDreamRoutine(ctx as never)).resolves.toBe("exists");

    expect(ctx.runAction).not.toHaveBeenCalled();
  });

  it("deletes a 03:00 dream routine a previous start failed to delete", async () => {
    const ctx = appContext([
      routine(DREAM_ROUTINE_NAME, true, "03:00"),
      routine(DREAM_ROUTINE_NAME),
    ]);

    await expect(ensureDreamRoutine(ctx as never)).resolves.toBe("replaced");

    expect(ctx.runAction).toHaveBeenCalledTimes(1);
    expect(ctx.runAction).toHaveBeenCalledWith("system:delete_routine", {
      routineId: `${DREAM_ROUTINE_NAME}-03:00-id`,
    });
  });

  it("throws when create_routine rejects the routine", async () => {
    const ctx = appContext([], {
      "system:create_routine": { status: "error", error: "bad trigger" },
    });

    await expect(ensureDreamRoutine(ctx as never)).rejects.toThrow(
      "create_routine failed: bad trigger",
    );
  });
});

describe("findDreamRoutine", () => {
  it("prefers the dream routine and falls back to the daily one", () => {
    const current = routine(DREAM_ROUTINE_NAME);
    const legacy = routine(LEGACY_DREAM_ROUTINE_NAME, false);

    expect(findDreamRoutine([legacy, current] as Routine[])).toBe(current);
    expect(findDreamRoutine([legacy] as Routine[])).toBe(legacy);
    expect(findDreamRoutine([routine("other")] as Routine[])).toBeUndefined();
  });

  it("prefers the moved dream routine over a 03:00 one not yet deleted", () => {
    const stale = routine(DREAM_ROUTINE_NAME, true, "03:00");
    const moved = routine(DREAM_ROUTINE_NAME);

    expect(findDreamRoutine([stale, moved] as Routine[])).toBe(moved);
  });
});
