import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { RoutinesRepository } from "../db/repositories/routines.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { newTriggerError } from "./create.js";
import { RESUME_SESSION_ACTION } from "./defer.js";
import { pauseRetiredEventRoutines, retiredEventNotice } from "./retired-event-routines.js";
import { FOLLOW_KEY_PREFIX } from "./synced-routine-key.js";
import type { EventBusTrigger } from "./types.js";
import { updateRoutine } from "./update.js";

const COMMENT: EventBusTrigger = {
  type: "event-bus",
  eventName: "provider:event:notion.notion_comment_created",
};
const LINEAR: EventBusTrigger = {
  type: "event-bus",
  eventName: "provider:event:linear.linear_public_team_issue_created",
};

let testDb: TestDb;
let routines: RoutinesRepository;

beforeEach(() => {
  testDb = createTestDb();
  routines = new RoutinesRepository(testDb.db);
});
afterEach(() => testDb.close());

const create = (
  trigger: EventBusTrigger,
  { actionName = "system:summon", key }: { actionName?: string; key?: string } = {},
) => routines.create({ name: "Notion comments", trigger, actionName, args: {}, key });
const enabled = async (id: string) => (await routines.findById(id))?.enabled;

describe("routines on a retired event", () => {
  it("pauses each and tells its owner once, leaving other events alone", async () => {
    const notion = await create(COMMENT);
    const linear = await create(LINEAR);
    const told: string[] = [];
    const run = () =>
      pauseRetiredEventRoutines({
        routines,
        tell: async (row, service) => void told.push(`${row.id} ${service}`),
      });
    await run();
    await run();
    expect(told).toEqual([`${notion} Notion`]);
    expect(await enabled(notion)).toBe(false);
    expect(await enabled(linear)).toBe(true);
  });

  it("leaves a defer wait to its trigger and a follow's routine to its follow", async () => {
    const wait = await create({ ...COMMENT, once: true }, { actionName: RESUME_SESSION_ACTION });
    const follow = await create(COMMENT, { key: `${FOLLOW_KEY_PREFIX}notion:x:y` });
    await pauseRetiredEventRoutines({
      routines,
      tell: async () => {
        throw new Error("told");
      },
    });
    expect(await enabled(wait)).toBe(true);
    expect(await enabled(follow)).toBe(true);
  });

  it("keeps one whose owner could not be told, for the next boot", async () => {
    const id = await create(COMMENT);
    await pauseRetiredEventRoutines({
      routines,
      tell: async () => {
        throw new Error("no chat");
      },
    });
    expect(await enabled(id)).toBe(true);
  });

  it("refuses a new one, and turning a paused one back on", async () => {
    expect(newTriggerError(COMMENT)).toContain("no longer receives Notion events");
    expect(newTriggerError(LINEAR)).toBeNull();
    const id = await create(COMMENT);
    await routines.update(id, { enabled: false });
    const engine = { activate: async () => {}, deactivate: async () => {} };
    expect(await updateRoutine({ routines, engine }, id, { enabled: true })).toMatchObject({
      status: "refused",
      error: expect.stringContaining("on a schedule"),
    });
  });

  it("names the routine and Rome's own connection in both languages", () => {
    expect(retiredEventNotice("Comments", "Notion", "zh-CN")).toContain(
      "「设置 → 连接」里连接 Notion",
    );
    expect(retiredEventNotice("Comments", "Notion", null)).toContain(
      "connect Notion in Settings → Connections",
    );
  });
});
