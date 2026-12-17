import { afterEach, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { updateRoutine, changeRoutine } from "../routines/update.js";
const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});
it("refuses every generic change to a brief routine, on the API and agent paths alike", async () => {
  const test = createTestDb();
  closes.push(test.close);
  const routines = new RoutinesRepository(test.db);
  const id = await routines.create({
    name: "Daily briefs",
    key: "concierge-brief:daily",
    actionName: "core:concierge_brief",
    args: { owner: "guardian" },
    enabled: false,
    trigger: {
      type: "schedule",
      localTime: "18:00",
      rrule: "FREQ=DAILY;BYHOUR=18",
      tzid: "UTC",
      tzMode: "floating",
    },
  });
  const deps = { routines, engine: { activate: async () => {}, deactivate: async () => {} } };
  // Pausing and resuming go through the brief's own rule (brief_configure,
  // or the Daily briefs row in Tasks), which keeps the owner's saved choice.
  expect(await updateRoutine(deps, id, { enabled: true })).toMatchObject({ status: "refused" });
  expect((await routines.findById(id))?.enabled).toBe(false);
  expect(await updateRoutine(deps, id, { enabled: false })).toMatchObject({ status: "refused" });
  expect(await changeRoutine(deps as never, id, { name: "Mine" })).toMatchObject({
    status: "refused",
  });
  expect(
    await changeRoutine(deps as never, id, {
      trigger: {
        type: "schedule",
        localTime: "09:00",
        rrule: "FREQ=WEEKLY;BYDAY=MO",
        tzid: "UTC",
        tzMode: "floating",
      },
    }),
  ).toMatchObject({ status: "refused" });
  expect(await changeRoutine(deps as never, id, { actionName: "system:summon" })).toMatchObject({
    status: "refused",
  });
});
