import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { createTestDb, type TestDb } from "../../test/db.js";
import { drizzleTurnTiers } from "./drizzle-turn-tiers.js";

describe("drizzleTurnTiers", () => {
  let testDb: TestDb;
  beforeEach(() => {
    testDb = createTestDb();
  });
  afterEach(() => testDb.close());

  it("keeps the tier a turn started at, for a later reader, and never another", () => {
    const writer = drizzleTurnTiers(testDb.db);
    writer.record({ turnId: "t-1", sessionId: "s-1", tier: "community" });
    writer.record({ turnId: "t-1", sessionId: "s-1", tier: "team" });
    // A reader built later, as after a restart, reads the first record.
    const reader = drizzleTurnTiers(testDb.db);
    expect(reader.tierOf("t-1")).toBe("community");
    expect(reader.tierOf("t-2")).toBeNull();
  });
});
