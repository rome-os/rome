import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { createTestDb, type TestDb } from "../../test/db.js";
import { ActionExecutionsRepository } from "./action-executions.js";

describe("argsOfSucceeded", () => {
  let testDb: TestDb;
  beforeEach(() => {
    testDb = createTestDb();
  });
  afterEach(() => testDb.close());

  it("leaves out a run that began before, though it finished after", async () => {
    const runs = new ActionExecutionsRepository(testDb.db);
    const since = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000 + 200);
    const run = (id: string, startedAt: number, status: "success" | "error") =>
      runs.create({
        actionName: "device",
        args: { id },
        startedAt: new Date(startedAt),
        finishedAt: new Date(),
        status,
      });
    await run("before", since.getTime() - 5_000, "success");
    await run("same second", since.getTime() + 300, "success");
    await run("after", since.getTime() + 5_000, "success");
    await run("failed", since.getTime() + 5_000, "error");
    expect(await runs.argsOfSucceeded(["device"], since)).toEqual([
      { id: "same second" },
      { id: "after" },
    ]);
    expect(await runs.argsOfSucceeded(["other"], since)).toEqual([]);
  });
});
