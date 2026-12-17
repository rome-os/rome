import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { eq } from "drizzle-orm";
import type { SessionActor } from "../access/session-actor.js";
import { romeSessions, settings } from "../db/schema.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { speakerFixture } from "../test/speakers.js";
import {
  backfillDirectMessageOwners,
  DIRECT_MESSAGE_OWNERS_DONE_KEY,
  type DirectMessageOwnersDeps,
} from "./direct-message-owners.js";

// What these pin: a direct message with one of Rome's own accounts stored with
// no owner gets the person of its earliest line whose sender is one, a
// guardian's as "guardian"; Rome's own lines and accounts that are nobody's are
// passed over; a group, a thread, a dashboard chat, a direct message on a
// person's own account and a row that records an owner are left alone; a
// sender that could not be told leaves its row and the run for next time; and
// a finished run is not run again.

const ALICE: SessionActor = { kind: "visitor", accountId: "cloud-alice", email: "a@example.com" };
const GUARDIAN: SessionActor = { kind: "guardian", userId: "seat-1", via: "account" };

describe("backfillDirectMessageOwners", () => {
  let testDb: TestDb;
  let seed: ReturnType<typeof speakerFixture>;
  let asked: string[];
  let people: Record<string, SessionActor | "unsure">;
  const deps: DirectMessageOwnersDeps = {
    personOf: async ({ platform, id }) => {
      asked.push(`${platform}:${id}`);
      return people[id] ?? null;
    },
    // The guardian's own Telegram account speaks on `telegram_user`.
    ownAccount: (channel) => channel === "telegram",
  };
  const ownerOf = (id: string) =>
    testDb.db
      .select({ ownerKey: romeSessions.ownerKey })
      .from(romeSessions)
      .where(eq(romeSessions.id, id))
      .get()?.ownerKey;
  const done = () =>
    testDb.db
      .select()
      .from(settings)
      .where(eq(settings.key, DIRECT_MESSAGE_OWNERS_DONE_KEY))
      .get() !== undefined;
  /** A direct message of `key` with Rome's speaker `id` in it, on `channel`. */
  const directMessage = (id: string, key: string, channel = "telegram") => {
    const chat = seed.chat("telegram", key, "dm");
    seed.speaker({ id, chat, accountId: "bot", sourceChannel: channel });
    return chat;
  };

  beforeEach(() => {
    testDb = createTestDb();
    seed = speakerFixture(testDb.db);
    asked = [];
    people = { "alice-tg": ALICE, "eric-tg": GUARDIAN };
  });
  afterEach(() => testDb.close());

  it("gives each direct message the person of its earliest line from one", async () => {
    const alice = directMessage("telegram:alice", "dm:bot:alice");
    seed.say({ id: "1", chat: alice, from: "bot", agent: "main", at: new Date(1_000) });
    seed.say({ id: "2", chat: alice, from: "stranger-tg", at: new Date(2_000) });
    seed.say({ id: "3", chat: alice, from: "alice-tg", at: new Date(3_000) });
    seed.say({ id: "4", chat: alice, from: "eric-tg", at: new Date(4_000) });
    const eric = directMessage("telegram:eric", "dm:bot:eric");
    seed.say({ id: "1", chat: eric, from: "eric-tg", at: new Date(1_000) });

    expect(await backfillDirectMessageOwners(testDb.db, deps)).toBe(2);
    expect(ownerOf("telegram:alice")).toBe("visitor:cloud-alice");
    expect(ownerOf("telegram:eric")).toBe("guardian");
    // Rome's own line is no one's to ask about, and each account is asked once.
    expect(asked.sort()).toEqual(["telegram:alice-tg", "telegram:eric-tg", "telegram:stranger-tg"]);
    expect(done()).toBe(true);
  });

  it("leaves groups, threads, dashboard chats, a person's own account and owned rows", async () => {
    const group = seed.chat("telegram", "-100200", "group");
    seed.speaker({
      id: "telegram:group",
      chat: group,
      accountId: "bot",
      sourceChannel: "telegram",
    });
    seed.speaker({
      id: "telegram:thread",
      chat: group,
      accountId: "bot",
      threadId: "7",
      sourceChannel: "telegram",
    });
    seed.say({ id: "1", chat: group, from: "alice-tg", at: new Date(1_000) });
    seed.say({ id: "2", chat: group, threadId: "7", from: "alice-tg", at: new Date(2_000) });
    const owned = seed.chat("telegram", "dm:bot:owned", "dm");
    seed.speaker({
      id: "telegram:owned",
      chat: owned,
      accountId: "bot",
      sourceChannel: "telegram",
      ownerKey: "visitor:x",
    });
    seed.say({ id: "1", chat: owned, from: "alice-tg", at: new Date(1_000) });
    // The guardian's own account, where Alice wrote to the guardian.
    const personal = directMessage("telegram_user:alice", "dm:eric:alice", "telegram_user");
    seed.say({ id: "1", chat: personal, from: "alice-tg", at: new Date(1_000) });
    // A dashboard chat is stored as a direct message too, and is never a connection's.
    const dashboard = seed.chat("webchat", "chat-1", "dm");
    seed.speaker({ id: "chat-1", chat: dashboard, accountId: "rome", sourceChannel: "webchat" });
    seed.say({ id: "1", chat: dashboard, from: "eric-tg", at: new Date(1_000) });
    const quiet = directMessage("telegram:stranger", "dm:bot:stranger");
    seed.say({ id: "1", chat: quiet, from: "stranger-tg", at: new Date(1_000) });

    expect(await backfillDirectMessageOwners(testDb.db, deps)).toBe(0);
    expect(ownerOf("telegram:group")).toBeNull();
    expect(ownerOf("telegram:thread")).toBeNull();
    expect(ownerOf("telegram:owned")).toBe("visitor:x");
    expect(ownerOf("telegram_user:alice")).toBeNull();
    expect(ownerOf("chat-1")).toBeNull();
    expect(ownerOf("telegram:stranger")).toBeNull();
  });

  it("leaves a row whose sender could not be told for the next run", async () => {
    const alice = directMessage("telegram:alice", "dm:bot:alice");
    seed.say({ id: "1", chat: alice, from: "alice-tg", at: new Date(1_000) });
    seed.say({ id: "2", chat: alice, from: "eric-tg", at: new Date(2_000) });
    people["alice-tg"] = "unsure";

    expect(await backfillDirectMessageOwners(testDb.db, deps)).toBe(0);
    // Not the later sender's, and not done.
    expect(ownerOf("telegram:alice")).toBeNull();
    expect(done()).toBe(false);

    people["alice-tg"] = ALICE;
    expect(await backfillDirectMessageOwners(testDb.db, deps)).toBe(1);
    expect(ownerOf("telegram:alice")).toBe("visitor:cloud-alice");
    expect(done()).toBe(true);
  });

  it("runs once", async () => {
    const alice = directMessage("telegram:alice", "dm:bot:alice");
    expect(await backfillDirectMessageOwners(testDb.db, deps)).toBe(0);
    expect(done()).toBe(true);

    seed.say({ id: "1", chat: alice, from: "alice-tg", at: new Date(1_000) });
    expect(await backfillDirectMessageOwners(testDb.db, deps)).toBe(0);
    expect(ownerOf("telegram:alice")).toBeNull();
  });
});
