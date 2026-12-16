import { afterEach, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { updateRoutine, changeRoutine } from "../routines/update.js";
const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});
it("shares brief trigger/action and resume rules across generic API and agent paths", async () => {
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
  expect(await updateRoutine(deps, id, { enabled: true })).toMatchObject({ status: "refused" });
  expect((await routines.findById(id))?.enabled).toBe(false);
  expect(await updateRoutine(deps, id, { enabled: false })).toMatchObject({ status: "updated" });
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
