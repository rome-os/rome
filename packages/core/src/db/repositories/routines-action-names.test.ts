import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { createTestDb, type TestDb } from "../../test/db.js";
import { RoutinesRepository } from "./routines.js";

const DAILY = {
  type: "schedule",
  localTime: "09:00",
  tzid: "UTC",
  tzMode: "fixed",
  rrule: "FREQ=DAILY",
} as const;

describe("routines saved under an action's old bare name", () => {
  let testDb: TestDb;
  let repo: RoutinesRepository;
  beforeEach(() => {
    testDb = createTestDb();
    repo = new RoutinesRepository(testDb.db);
  });
  afterEach(() => testDb.close());

  it("fire by the action's full ID, and full IDs stay as they are", async () => {
    const save = (actionName: string) =>
      repo.create({ name: actionName, trigger: DAILY, actionName, args: {} });
    const bare = await save("system_upgrade");
    const full = await save("system:send_message");
    const unknown = await save("gone_action");

    const renamed = await repo.deprecatedQualifyActionNames({
      system_upgrade: "system:system_upgrade",
      send_message: "system:send_message",
    });

    expect(renamed).toBe(1);
    expect((await repo.findById(bare))?.actionName).toBe("system:system_upgrade");
    expect((await repo.findById(full))?.actionName).toBe("system:send_message");
    expect((await repo.findById(unknown))?.actionName).toBe("gone_action");
  });

  it("fire the call it is now, arguments included", async () => {
    const save = (actionName: string, name = actionName) =>
      repo.create({ name, trigger: DAILY, actionName, args: { host: "a", path: "/" } });
    const old = await save("system:call_shop");
    const short = await save("system:call_shop", "call_shop");
    const named = await save("system:call_shop", "Morning orders");
    const other = await save("system:send_message");

    const rewritten = await repo.deprecatedRewriteCalls((name, { host: _host, ...args }) =>
      name === "system:call_shop" ? { actionName: "shop:call", account: "a", args } : undefined,
    );

    expect(rewritten).toEqual([old, short, named]);
    // One that was named for its action is named for the action it has now.
    expect((await repo.findById(short))?.name).toBe("shop:call");
    expect((await repo.findById(named))?.name).toBe("Morning orders");
    expect(await repo.findById(old)).toMatchObject({
      name: "shop:call",
      actionName: "shop:call",
      account: "a",
      args: { path: "/" },
    });
    expect(await repo.findById(other)).toMatchObject({ args: { host: "a", path: "/" } });
  });
});
