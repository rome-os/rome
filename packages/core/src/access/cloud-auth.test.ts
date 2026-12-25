import { describe, it, expect, beforeEach, afterEach } from "@rstest/core";
import { resolveCloudAuthEnabled } from "./cloud-auth.js";
import { CLOUD_GUARDIAN_PASSWORD_SENTINEL } from "./guardian-auth-state.js";
import { guardianAuth } from "../db/schema.js";
import { createTestDb, type TestDb } from "../test/db.js";

function resolveFor(slug: string | undefined): Promise<boolean> {
  if (slug === undefined) delete process.env.PANTHEON_SLUG;
  else process.env.PANTHEON_SLUG = slug;
  return resolveCloudAuthEnabled(testDb.db);
}

let testDb: TestDb;
const originalSlug = process.env.PANTHEON_SLUG;

beforeEach(() => {
  testDb = createTestDb();
});
afterEach(() => {
  if (originalSlug === undefined) delete process.env.PANTHEON_SLUG;
  else process.env.PANTHEON_SLUG = originalSlug;
  testDb.close();
});

/** Seed a guardian seat. A cloud seat carries the sentinel (no local password). */
function insertGuardian(passwordHash: string): void {
  testDb.db
    .insert(guardianAuth)
    .values({
      id: "g1",
      userId: "user-1",
      passwordHash,
      accountId: "acct-1",
      onboardingComplete: true,
      createdAt: new Date(),
    })
    .run();
}

describe("resolveCloudAuthEnabled", () => {
  it("is on for an instance with a slug", async () => {
    expect(await resolveFor("s")).toBe(true);
  });

  it("is off for an instance without a slug", async () => {
    expect(await resolveFor(undefined)).toBe(false);
  });

  it("is on for an instance with a slug whose guardian has a local password", async () => {
    insertGuardian("real-bcrypt-hash");
    expect(await resolveFor("s")).toBe(true);
  });

  it("is off without a slug when the guardian has a local password", async () => {
    insertGuardian("real-bcrypt-hash");
    expect(await resolveFor(undefined)).toBe(false);
  });

  it("stays on without a slug once the guardian has no local password", async () => {
    insertGuardian(CLOUD_GUARDIAN_PASSWORD_SENTINEL);
    expect(await resolveFor(undefined)).toBe(true);
  });
});
