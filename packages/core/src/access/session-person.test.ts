import { afterEach, describe, expect, it } from "@rstest/core";
import { createTestDb, type TestDb } from "../test/db.js";
import { sessionPerson } from "./session-person.js";

// What this pins: a community account is no person, so it names nobody
// (docs/product/access/between-concepts.md, requirement 6).

describe("sessionPerson", () => {
  let test: TestDb | undefined;
  afterEach(() => test?.close());

  it("names nobody for a community account or an anonymous viewer", async () => {
    test = createTestDb();
    const community = {
      kind: "community" as const,
      account: { platform: "discord", id: "tao" },
      installationId: "inst-1",
      role: "member" as const,
    };
    expect(await sessionPerson(test.db, community)).toBeNull();
    expect(await sessionPerson(test.db, { kind: "anonymous" })).toBeNull();
  });
});
