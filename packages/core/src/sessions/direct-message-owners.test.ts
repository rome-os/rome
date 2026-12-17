import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { eq } from "drizzle-orm";
import type { SessionActor } from "../access/session-actor.js";
import { romeSessions, settings } from "../db/schema.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { speakerFixture } from "../test/speakers.js";
import {
  backfillDirectMessageOwners,
  DIRECT_MESSAGE_OWNERS_DONE_KEY,
  type PersonOfAccount,
} from "./direct-message-owners.js";

// What these pin: a direct message stored with no owner gets the person of its
// earliest line whose sender is one, a guardian's as "guardian"; Rome's own
// lines and accounts that are nobody's are passed over; a group, a thread, a
// dashboard chat and a row that records an owner are left alone; and a finished run is not run again.

const ALICE: SessionActor = { kind: "visitor", accountId: "cloud-alice", email: "a@example.com" };
const GUARDIAN: SessionActor = { kind: "guardian", userId: "seat-1", via: "account" };

describe("backfillDirectMessageOwners", () => {
  let testDb: TestDb;
  let seed: ReturnType<typeof speakerFixture>;
  let asked: string[];
  const people: Record<string, SessionActor> = { "alice-tg": ALICE, "eric-tg": GUARDIAN };
  const personOf: PersonOfAccount = async ({ platform, id }) => {
    asked.push(`${platform}:${id}`);
    return people[id] ?? null;
  };
  const ownerOf = (id: string) =>
    testDb.db
      .select({ ownerKey: romeSessions.ownerKey })
      .from(romeSessions)
      .where(eq(romeSessions.id, id))
      .get()?.ownerKey;

  beforeEach(() => {
    testDb = createTestDb();
    seed = speakerFixture(testDb.db);
    asked = [];
  });
  afterEach(() => testDb.close());

  it("gives each direct message the person of its earliest line from one", async () => {
    const alice = seed.chat("telegram", "dm:bot:alice", "dm");
    seed.speaker({ id: "telegram:alice", chat: alice, accountId: "bot" });
    seed.say({ id: "1", chat: alice, from: "bot", agent: "main", at: new Date(1_000) });
    seed.say({ id: "2", chat: alice, from: "stranger-tg", at: new Date(2_000) });
    seed.say({ id: "3", chat: alice, from: "alice-tg", at: new Date(3_000) });
    seed.say({ id: "4", chat: alice, from: "eric-tg", at: new Date(4_000) });
    const eric = seed.chat("telegram", "dm:bot:eric", "dm");
    seed.speaker({ id: "telegram:eric", chat: eric, accountId: "bot" });
    seed.say({ id: "1", chat: eric, from: "eric-tg", at: new Date(1_000) });

    expect(await backfillDirectMessageOwners(testDb.db, personOf)).toBe(2);
    expect(ownerOf("telegram:alice")).toBe("visitor:cloud-alice");
    expect(ownerOf("telegram:eric")).toBe("guardian");
    // Rome's own line is no one's to ask about, and each account is asked once.
    expect(asked.sort()).toEqual(["telegram:alice-tg", "telegram:eric-tg", "telegram:stranger-tg"]);
  });

  it("leaves groups, threads, owned rows and direct messages no person wrote in", async () => {
    const group = seed.chat("telegram", "-100200", "group");
    seed.speaker({ id: "telegram:group", chat: group, accountId: "bot" });
    seed.speaker({ id: "telegram:thread", chat: group, accountId: "bot", threadId: "7" });
    seed.say({ id: "1", chat: group, from: "alice-tg", at: new Date(1_000) });
    seed.say({ id: "2", chat: group, threadId: "7", from: "alice-tg", at: new Date(2_000) });
    const owned = seed.chat("telegram", "dm:bot:owned", "dm");
    seed.speaker({ id: "telegram:owned", chat: owned, accountId: "bot", ownerKey: "visitor:x" });
    seed.say({ id: "1", chat: owned, from: "alice-tg", at: new Date(1_000) });
    // A dashboard chat is stored as a direct message too, and is never a connection's.
    const dashboard = seed.chat("webchat", "chat-1", "dm");
    seed.speaker({ id: "chat-1", chat: dashboard, accountId: "rome" });
    seed.say({ id: "1", chat: dashboard, from: "eric-tg", at: new Date(1_000) });
    const quiet = seed.chat("telegram", "dm:bot:stranger", "dm");
    seed.speaker({ id: "telegram:stranger", chat: quiet, accountId: "bot" });
    seed.say({ id: "1", chat: quiet, from: "stranger-tg", at: new Date(1_000) });

    expect(await backfillDirectMessageOwners(testDb.db, personOf)).toBe(0);
    expect(ownerOf("telegram:group")).toBeNull();
    expect(ownerOf("telegram:thread")).toBeNull();
    expect(ownerOf("telegram:owned")).toBe("visitor:x");
    expect(ownerOf("telegram:stranger")).toBeNull();
    expect(ownerOf("chat-1")).toBeNull();
  });

  it("runs once", async () => {
    const alice = seed.chat("telegram", "dm:bot:alice", "dm");
    seed.speaker({ id: "telegram:alice", chat: alice, accountId: "bot" });
    expect(await backfillDirectMessageOwners(testDb.db, personOf)).toBe(0);
    expect(
      testDb.db
        .select()
        .from(settings)
        .where(eq(settings.key, DIRECT_MESSAGE_OWNERS_DONE_KEY))
        .get(),
    ).toBeDefined();

    seed.say({ id: "1", chat: alice, from: "alice-tg", at: new Date(1_000) });
    expect(await backfillDirectMessageOwners(testDb.db, personOf)).toBe(0);
    expect(ownerOf("telegram:alice")).toBeNull();
  });
});
