import { describe, it, expect, beforeEach, afterEach } from "@rstest/core";
import { sql } from "drizzle-orm";
import { createTestDb, type TestDb, identityConnectionKindOf } from "../../test/db.js";
import {
  type LinkedInMirror,
  LinkedInStoreRepository,
  linkedInMemberIdFromProfileUrl,
} from "./linkedin-store.js";

describe("LinkedInStoreRepository", () => {
  let testDb: TestDb;
  let repo: LinkedInStoreRepository;
  let mirror: LinkedInMirror;

  beforeEach(() => {
    testDb = createTestDb();
    repo = new LinkedInStoreRepository(testDb.db);
    mirror = repo.mirrorOf("me");
  });

  afterEach(() => {
    testDb.close();
  });

  const thread = (threadId: string, at: Date) => ({
    threadId,
    threadUrl: `https://www.linkedin.com/messaging/thread/${threadId}/`,
    personName: "Ada Lovelace",
    lastMessagePreview: "See you Sunday?",
    lastMessageAt: at,
    unread: true,
    counterpartyType: "member",
    category: "INBOX,PRIMARY_INBOX",
  });

  it("upserts threads and reads back watermarks", async () => {
    const at = new Date("2026-08-19T20:00:00Z");
    await mirror.upsertThreads([thread("t1", at)]);

    const cursors = await mirror.getThreadCursors(["t1", "missing"]);
    expect(cursors.size).toBe(1);
    const cursor = cursors.get("t1");
    expect(cursor?.lastMessageAt?.getTime()).toBe(at.getTime());
    expect(cursor?.lastMessagePreview).toBe("See you Sunday?");
    expect(cursor?.lastSyncedAt).toBeNull();
    expect(cursor?.participantsLastReadAt).toBeNull();
  });

  describe("reply targets", () => {
    const recipient = { participantId: "ACoAAAda", type: "member", isSelf: false };
    const owner = { participantId: "ACoAASelf", type: "member", isSelf: true };
    const seed = async (id = "reply-thread") => {
      await mirror.upsertThreads([thread(id, new Date())]);
      await mirror.upsertThreadParticipants(id, [recipient, owner]);
      await mirror.markThreadSynced(id, { isGroup: false });
    };

    it("resolves a member to an existing direct thread and rechecks the same target by thread", async () => {
      await seed();
      const target = await mirror.findReplyTarget({ participantId: recipient.participantId });
      expect(target).toEqual({
        threadId: "reply-thread",
        threadUrl: thread("reply-thread", new Date()).threadUrl,
        participantId: recipient.participantId,
        selfParticipantId: owner.participantId,
      });
      expect(await mirror.findReplyTarget({ threadId: "reply-thread" })).toEqual(target);
      expect(await mirror.findReplyTarget({ participantId: owner.participantId })).toBeNull();
    });

    it("does not choose between multiple direct conversations", async () => {
      await seed("one");
      await seed("two");
      expect(await mirror.findReplyTarget({ participantId: recipient.participantId })).toBeNull();
    });

    it("refuses groups, incomplete membership, and missing threads", async () => {
      expect(await mirror.findReplyTarget({ threadId: "missing" })).toBeNull();
      await seed();
      await mirror.markThreadSynced("reply-thread", { isGroup: true });
      expect(await mirror.findReplyTarget({ threadId: "reply-thread" })).toBeNull();
      await mirror.markThreadSynced("reply-thread", { isGroup: false });
      await mirror.upsertThreadParticipants("reply-thread", [
        recipient,
        owner,
        { ...recipient, participantId: "ACoAAThird" },
      ]);
      expect(await mirror.findReplyTarget({ threadId: "reply-thread" })).toBeNull();
      await mirror.upsertThreadParticipants("reply-thread", [recipient]);
      expect(await mirror.findReplyTarget({ threadId: "reply-thread" })).toBeNull();
    });

    it("refuses membership inferred only from message senders", async () => {
      await mirror.upsertThreads([thread("seeded", new Date())]);
      await mirror.upsertMessages(
        [recipient, owner].map((p) => ({
          threadId: "seeded",
          messageId: p.participantId,
          senderProfileUrl: `https://www.linkedin.com/in/${p.participantId}/`,
          senderIsSelf: p.isSelf,
          senderType: "member",
          text: "hello",
        })),
      );
      await mirror.backfillParticipantsFromMessages();
      await mirror.markThreadSynced("seeded", { isGroup: false });
      expect(await mirror.findReplyTarget({ participantId: recipient.participantId })).toBeNull();
    });
  });

  it("a re-listed thread keeps learned fields when the listing drops them", async () => {
    const at = new Date("2026-08-19T20:00:00Z");
    await mirror.upsertThreads([thread("t1", at)]);
    await mirror.upsertThreads([
      {
        threadId: "t1",
        threadUrl: "https://www.linkedin.com/messaging/thread/t1/",
        personName: null,
        lastMessagePreview: null,
        lastMessageAt: null,
        unread: false,
      },
    ]);

    const cursor = (await mirror.getThreadCursors(["t1"])).get("t1");
    expect(cursor?.lastMessagePreview).toBe("See you Sunday?");
    expect(cursor?.lastMessageAt?.getTime()).toBe(at.getTime());
  });

  // The group flag is read through what it decides rather than read back as a
  // field: a thread LinkedIn calls a group is not one of its members' direct
  // threads, so its messages stop counting towards that member. That is the
  // whole reason the poller stores the flag, and the only reader left.
  const memberOf = async (participantId: string) =>
    (await repo.listParticipants()).find((row) => row.participantId === participantId);

  /** One mirrored 1:1 thread with a single message on it. */
  const seedDirectThread = async (threadId: string) => {
    await mirror.upsertThreads([thread(threadId, new Date("2026-08-19T20:00:00Z"))]);
    await mirror.upsertThreadParticipants(threadId, [
      { participantId: "ACoAAAda0001", name: "Ada Lovelace", isSelf: false },
      { participantId: "ACoAASelf001", name: "Guardian", isSelf: true },
    ]);
    await mirror.upsertMessages([
      {
        messageId: `${threadId}-m1`,
        threadId,
        sentAt: new Date("2026-08-19T19:00:00Z"),
        senderName: "Ada Lovelace",
        senderProfileUrl: null,
        senderHeadline: null,
        senderType: "member",
        senderIsSelf: false,
        text: "See you Sunday?",
        subject: null,
        reactionCount: null,
      },
    ]);
  };

  it("markThreadSynced advances the watermark and records the group flag", async () => {
    await seedDirectThread("t1");
    expect((await memberOf("ACoAAAda0001"))?.messageCount).toBe(1);

    await mirror.markThreadSynced("t1", {
      conversationTitle: "Weekend plans",
      isGroup: true,
    });

    expect((await mirror.getThreadCursors(["t1"])).get("t1")?.lastSyncedAt).not.toBeNull();
    // The snapshot said "group", so the thread stops being Ada's history.
    expect((await memberOf("ACoAAAda0001"))?.messageCount).toBe(0);
  });

  it("null snapshot metadata never clears what an earlier snapshot learned", async () => {
    await seedDirectThread("t1");
    await mirror.markThreadSynced("t1", { conversationTitle: "Weekend plans", isGroup: true });
    // A later snapshot from an older plugin reports nothing.
    await mirror.markThreadSynced("t1", { conversationTitle: null, isGroup: null });

    // Still a group. A null that overwrote would silently hand nine other
    // people's words back to Ada.
    expect((await memberOf("ACoAAAda0001"))?.messageCount).toBe(0);
  });

  it("a never-snapshotted thread is unknown rather than a group", async () => {
    await seedDirectThread("t1");
    // No snapshot has run, so the flag is null — and null is not a group, or a
    // thread would be withheld from its own counterparty until one did.
    expect((await mirror.getThreadCursors(["t1"])).get("t1")?.lastSyncedAt).toBeNull();
    expect((await memberOf("ACoAAAda0001"))?.messageCount).toBe(1);
  });

  it("message upsert is idempotent and refreshes mutable fields", async () => {
    await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
    const base = {
      messageId: "m1",
      threadId: "t1",
      sentAt: new Date("2026-08-19T19:00:00Z"),
      senderName: "Ada Lovelace",
      senderProfileUrl: "https://www.linkedin.com/in/ada/",
      senderHeadline: "Engineer",
      senderType: "member",
      senderIsSelf: false,
      text: "See you Sunday?",
      subject: null,
      reactionCount: null,
    };
    await mirror.upsertMessages([base]);
    // The same message re-snapshotted later: an edit and a new reaction.
    await mirror.upsertMessages([{ ...base, text: "See you Sunday at 7?", reactionCount: 2 }]);

    const history = await mirror.fetchHistory("t1", new Date(0));
    expect(history).toHaveLength(1);
    expect(history[0].text).toBe("See you Sunday at 7?");
  });

  it("fetchHistory scopes by thread, filters by since, and orders chronologically", async () => {
    await mirror.upsertThreads([
      thread("t1", new Date("2026-08-19T20:00:00Z")),
      thread("t2", new Date("2026-08-19T20:00:00Z")),
    ]);
    const msg = (threadId: string, messageId: string, iso: string, text: string) => ({
      messageId,
      threadId,
      sentAt: new Date(iso),
      senderName: "Ada Lovelace",
      senderProfileUrl: null,
      senderHeadline: null,
      senderType: "member",
      senderIsSelf: false,
      text,
      subject: null,
      reactionCount: null,
    });
    await mirror.upsertMessages([
      msg("t1", "m-old", "2026-08-10T10:00:00Z", "old"),
      msg("t1", "m-new", "2026-08-19T10:00:00Z", "new"),
      msg("t2", "m-other", "2026-08-19T11:00:00Z", "other thread"),
    ]);

    const all = await mirror.fetchHistory(null, new Date("2026-08-01T00:00:00Z"));
    expect(all.map((m) => m.messageId)).toEqual(["m-old", "m-new", "m-other"]);

    const recentT1 = await mirror.fetchHistory("t1", new Date("2026-08-15T00:00:00Z"));
    expect(recentT1.map((m) => m.messageId)).toEqual(["m-new"]);
    expect(recentT1[0].threadName).toBe("Ada Lovelace");
  });

  describe("thread participants", () => {
    const ada = {
      participantId: "ACoAAAda0001",
      name: "Ada Lovelace",
      headline: "Engineer",
      type: "member",
      isSelf: false,
    };
    const grace = {
      participantId: "ACoAAGrace002",
      name: "Grace Hopper",
      headline: "Rear Admiral",
      type: "member",
      isSelf: false,
    };
    const self = {
      participantId: "ACoAASelf0003",
      name: "Me Myself",
      headline: null,
      type: "member",
      isSelf: true,
    };

    // createTestDb applies the real migration folder, so reaching these tables
    // at all proves the generated migration created them.
    it("the migrations create both tables and the participant_id index", () => {
      const objects = testDb.db.all(sql`
        SELECT name, type FROM sqlite_master
        WHERE name IN (
          'linkedin_participants',
          'linkedin_thread_participants',
          'idx_linkedin_thread_participants_participant'
        )
      `) as Array<{ name: string; type: string }>;
      const byName = new Map(objects.map((o) => [o.name, o.type]));

      expect(byName.get("linkedin_participants")).toBe("table");
      expect(byName.get("linkedin_thread_participants")).toBe("table");
      expect(byName.get("idx_linkedin_thread_participants_participant")).toBe("index");
    });

    it("the migrations add the per-thread membership read timestamp", () => {
      const columns = testDb.db.all(
        sql`SELECT name FROM pragma_table_info('linkedin_threads')`,
      ) as Array<{ name: string }>;
      expect(columns.map((c) => c.name)).toContain("participants_last_read_at");
    });

    it("the migrations add durable per-profile sync and retry state", () => {
      const columns = testDb.db.all(
        sql`SELECT name FROM pragma_table_info('linkedin_participants')`,
      ) as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).toEqual(
        expect.arrayContaining([
          "profile_url",
          "last_successful_sync_at",
          "profile_sync_failure_count",
          "profile_sync_retry_at",
        ]),
      );
    });

    it("upserting the same participant set twice leaves one row per participant", async () => {
      await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
      await mirror.upsertThreadParticipants("t1", [ada, grace, self]);
      await mirror.upsertThreadParticipants("t1", [ada, grace, self]);

      const participants = await mirror.getThreadParticipants("t1");
      expect(participants.map((p) => p.participantId)).toEqual([
        ada.participantId,
        grace.participantId,
        self.participantId,
      ]);

      // Person-level facts are stored once, not once per thread.
      const personRows = testDb.db.all(sql`
        SELECT COUNT(*) AS c FROM linkedin_participants
      `) as Array<{ c: number }>;
      expect(Number(personRows[0].c)).toBe(3);
    });

    it("upserting a smaller set for a thread drops the members that are gone", async () => {
      await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
      await mirror.upsertThreadParticipants("t1", [ada, grace, self]);
      await mirror.upsertThreadParticipants("t1", [ada, self]);

      const participants = await mirror.getThreadParticipants("t1");
      expect(participants.map((p) => p.participantId)).toEqual([
        ada.participantId,
        self.participantId,
      ]);
      // Membership went away; the person's account is kept for other threads.
      const personRows = testDb.db.all(sql`
        SELECT COUNT(*) AS c FROM linkedin_participants WHERE participant_id = ${grace.participantId}
      `) as Array<{ c: number }>;
      expect(Number(personRows[0].c)).toBe(1);
    });

    it("returns each participant's person-level facts, refreshed by a later snapshot", async () => {
      await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
      await mirror.upsertThreadParticipants("t1", [ada, self]);
      // A later snapshot: Ada changed her headline, and reports no type.
      await mirror.upsertThreadParticipants("t1", [
        { ...ada, headline: "Countess of Lovelace", type: null },
        self,
      ]);

      const participants = await mirror.getThreadParticipants("t1");
      const row = participants.find((p) => p.participantId === ada.participantId);
      expect(row?.name).toBe("Ada Lovelace");
      expect(row?.headline).toBe("Countess of Lovelace");
      // Null means "the snapshot did not say", never "unset what we learned".
      expect(row?.type).toBe("member");
      expect(row?.isSelf).toBe(false);
      expect(participants.find((p) => p.participantId === self.participantId)?.isSelf).toBe(true);
    });

    it("the reverse lookup returns every thread a participant belongs to", async () => {
      await mirror.upsertThreads([
        thread("t1", new Date("2026-08-19T20:00:00Z")),
        thread("t2", new Date("2026-08-18T20:00:00Z")),
        thread("t3", new Date("2026-08-17T20:00:00Z")),
      ]);
      await mirror.upsertThreadParticipants("t1", [ada, self]);
      await mirror.upsertThreadParticipants("t2", [ada, grace, self]);
      await mirror.upsertThreadParticipants("t3", [grace, self]);

      expect(await mirror.getParticipantThreadIds(ada.participantId)).toEqual(["t1", "t2"]);
      expect(await mirror.getParticipantThreadIds(grace.participantId)).toEqual(["t2", "t3"]);
      expect(await mirror.getParticipantThreadIds(self.participantId)).toEqual(["t1", "t2", "t3"]);
      expect(await mirror.getParticipantThreadIds("ACoAANobody")).toEqual([]);
    });

    it("an empty set clears a thread's membership and reads back empty", async () => {
      await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
      await mirror.upsertThreadParticipants("t1", [ada, self]);
      await mirror.upsertThreadParticipants("t1", []);

      expect(await mirror.getThreadParticipants("t1")).toEqual([]);
      expect(await mirror.getParticipantThreadIds(ada.participantId)).toEqual([]);
    });

    it("a failure part-way through a replace leaves the previous set intact", async () => {
      await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
      await mirror.upsertThreadParticipants("t1", [grace]);

      // More than one chunk, with the failure in the last one: without a
      // transaction the earlier chunks land and the thread ends up
      // over-inclusive — new members added, the departed one never deleted.
      const many = Array.from({ length: 200 }, (_, i) => ({
        participantId: `ACoAAFill${String(i).padStart(4, "0")}`,
        name: `Filler ${i}`,
        headline: null,
        type: "member",
        isSelf: false,
      }));
      // better-sqlite3 refuses to bind an object, so this throws mid-replace.
      const unbindable = {
        participantId: {} as unknown as string,
        name: "Boom",
        headline: null,
        type: "member",
        isSelf: false,
      };

      await expect(mirror.upsertThreadParticipants("t1", [...many, unbindable])).rejects.toThrow();

      expect((await mirror.getThreadParticipants("t1")).map((p) => p.participantId)).toEqual([
        grace.participantId,
      ]);
      const accounts = testDb.db.all(sql`
        SELECT COUNT(*) AS c FROM linkedin_participants
      `) as Array<{ c: number }>;
      expect(Number(accounts[0].c)).toBe(1);
    });

    it("is_self survives a re-snapshot and follows the viewer's answer", async () => {
      await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
      await mirror.upsertThreadParticipants("t1", [ada, self]);
      // A later snapshot reporting the same set must not flip the owner's row.
      await mirror.upsertThreadParticipants("t1", [ada, self]);

      const after = await mirror.getThreadParticipants("t1");
      expect(after.find((p) => p.participantId === self.participantId)?.isSelf).toBe(true);
      expect(after.find((p) => p.participantId === ada.participantId)?.isSelf).toBe(false);
    });

    it("membership is per thread — one thread's set never disturbs another's", async () => {
      await mirror.upsertThreads([
        thread("t1", new Date("2026-08-19T20:00:00Z")),
        thread("t2", new Date("2026-08-18T20:00:00Z")),
      ]);
      await mirror.upsertThreadParticipants("t1", [ada, grace]);
      await mirror.upsertThreadParticipants("t2", [ada]);
      // Rewriting t2 down to nothing leaves t1 untouched.
      await mirror.upsertThreadParticipants("t2", []);

      expect((await mirror.getThreadParticipants("t1")).map((p) => p.participantId)).toEqual([
        ada.participantId,
        grace.participantId,
      ]);
      expect(await mirror.getParticipantThreadIds(ada.participantId)).toEqual(["t1"]);
    });

    // These tables are a cache of a pull-only mirror, so a read of them has to
    // say when it was taken. `getThreadParticipantSet` pairs the membership
    // with that timestamp; a null one means "never authoritatively read".
    describe("membership freshness", () => {
      it("a thread that has never been read reports a null last-read time", async () => {
        await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);

        const set = await mirror.getThreadParticipantSet("t1");
        expect(set.participants).toEqual([]);
        expect(set.lastReadAt).toBeNull();
      });

      it("replacing a thread's participants records when the membership was read", async () => {
        await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
        const before = Date.now();
        await mirror.upsertThreadParticipants("t1", [ada, self]);
        const after = Date.now();

        const set = await mirror.getThreadParticipantSet("t1");
        expect(set.participants.map((p) => p.participantId)).toEqual([
          ada.participantId,
          self.participantId,
        ]);
        const readAt = set.lastReadAt?.getTime() ?? 0;
        // Second-resolution storage: floor the window so a read taken at
        // x.9s and stored as x.0s still lands inside it.
        expect(readAt).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000);
        expect(readAt).toBeLessThanOrEqual(after);
        expect(
          (await mirror.getThreadCursors(["t1"])).get("t1")?.participantsLastReadAt?.getTime(),
        ).toBe(readAt);
      });

      it("a later read advances the last-read time", async () => {
        await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
        await mirror.upsertThreadParticipants("t1", [ada]);
        // Backdate the first read so the second is unambiguously newer than it.
        testDb.db.run(
          sql`UPDATE linkedin_threads SET participants_last_read_at = 1000 WHERE thread_id = 't1'`,
        );

        await mirror.upsertThreadParticipants("t1", [ada, grace]);

        const set = await mirror.getThreadParticipantSet("t1");
        expect(set.lastReadAt?.getTime()).toBeGreaterThan(1000 * 1000);
      });

      it("a re-read whose membership changed leaves the stored set matching it", async () => {
        await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
        await mirror.upsertThreadParticipants("t1", [ada, grace, self]);
        // Grace left, a new member joined.
        await mirror.upsertThreadParticipants("t1", [
          ada,
          self,
          { ...grace, participantId: "ACoAANew00004", name: "New Person" },
        ]);

        const set = await mirror.getThreadParticipantSet("t1");
        expect(set.participants.map((p) => p.participantId).sort()).toEqual([
          ada.participantId,
          "ACoAANew00004",
          self.participantId,
        ]);
        expect(set.lastReadAt).not.toBeNull();
      });
    });

    describe("participant profile freshness", () => {
      it("replaces membership without claiming that profile metadata was refreshed", async () => {
        await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);

        await mirror.replaceThreadParticipantMembership("t1", [
          { participantId: ada.participantId, isSelf: false },
          { participantId: self.participantId, isSelf: true },
        ]);

        expect((await mirror.getThreadParticipantSet("t1")).lastReadAt).not.toBeNull();
        const states = await mirror.getParticipantProfileSyncStates([
          ada.participantId,
          self.participantId,
        ]);
        expect(states.get(ada.participantId)).toMatchObject({
          lastSuccessfulSyncAt: null,
          profileSyncFailureCount: 0,
          profileSyncRetryAt: null,
        });
        expect(states.get(self.participantId)?.lastSuccessfulSyncAt).toBeNull();
      });

      it("a successful profile sync stores metadata and clears prior backoff", async () => {
        const retryAt = new Date("2026-09-12T06:00:00Z");
        await mirror.recordParticipantProfileSyncFailure(
          { participantId: ada.participantId, isSelf: false },
          3,
          retryAt,
        );

        await mirror.upsertParticipantProfile({
          ...ada,
          profileUrl: "https://www.linkedin.com/in/ACoAAAda0001/",
        });

        const state = (await mirror.getParticipantProfileSyncStates([ada.participantId])).get(
          ada.participantId,
        );
        expect(state?.lastSuccessfulSyncAt).not.toBeNull();
        expect(state?.profileSyncFailureCount).toBe(0);
        expect(state?.profileSyncRetryAt).toBeNull();
        const rows = testDb.db.all(sql`
          SELECT profile_url AS profileUrl
          FROM linkedin_participants
          WHERE participant_id = ${ada.participantId}
        `) as Array<{ profileUrl: string | null }>;
        expect(rows[0]?.profileUrl).toBe("https://www.linkedin.com/in/ACoAAAda0001/");
      });

      it("a failure preserves the last success and retry state across repository instances", async () => {
        await mirror.upsertParticipantProfile(ada);
        const successfulAt = (
          await mirror.getParticipantProfileSyncStates([ada.participantId])
        ).get(ada.participantId)?.lastSuccessfulSyncAt;
        const retryAt = new Date("2026-09-12T06:00:00Z");

        await mirror.recordParticipantProfileSyncFailure(
          { participantId: ada.participantId, isSelf: false },
          2,
          retryAt,
        );

        const recreated = new LinkedInStoreRepository(testDb.db).mirrorOf("me");
        expect(
          (await recreated.getParticipantProfileSyncStates([ada.participantId])).get(
            ada.participantId,
          ),
        ).toEqual({
          participantId: ada.participantId,
          lastSuccessfulSyncAt: successfulAt,
          profileSyncFailureCount: 2,
          profileSyncRetryAt: retryAt,
        });
      });
    });

    // The count a reader sees is a fact about the stored membership, not a
    // scalar the thread snapshot volunteered. The two used to be independent —
    // the number said "5" while the table held three people and nothing could
    // tell which was wrong. No read hands that count out any more, so what is
    // left to hold is the schema: the column that allowed the disagreement.
    describe("participant count derived from membership", () => {
      it("the migrations drop the standalone participant_count column", () => {
        const columns = testDb.db.all(
          sql`SELECT name FROM pragma_table_info('linkedin_threads')`,
        ) as Array<{ name: string }>;
        expect(columns.map((c) => c.name)).not.toContain("participant_count");
      });
    });

    describe("participant read", () => {
      beforeEach(async () => {
        await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
        await mirror.upsertThreadParticipants("t1", [ada, self]);
      });

      it("lists every mirrored account with its thread count", async () => {
        const rows = await repo.listParticipants();

        expect(rows.map((r) => r.participantId)).toEqual([ada.participantId, self.participantId]);
        expect(rows[0].threadCount).toBe(1);
        expect(rows[0].headline).toBe("Engineer");
      });

      it("bounds the participant read by default and reads it whole on limit: null", async () => {
        expect(await repo.listParticipants({ limit: 1 })).toHaveLength(1);
        expect(await repo.listParticipants({ limit: null })).toHaveLength(2);
        // The no-argument call is the one the address book's fold makes.
        expect(await repo.listParticipants()).toHaveLength(2);
      });
    });

    // Every sender the mirror already stored carries its member id inside
    // `linkedin_messages.sender_profile_url`, so the tables can be seeded from
    // data on disk rather than a fresh crawl.
    describe("backfill from stored messages", () => {
      const message = (
        threadId: string,
        messageId: string,
        overrides: Record<string, unknown> = {},
      ) => ({
        messageId,
        threadId,
        sentAt: new Date("2026-08-19T19:00:00Z"),
        senderName: "Ada Lovelace",
        senderProfileUrl: "https://www.linkedin.com/in/ACoAAAda0001/",
        senderHeadline: "Engineer",
        senderType: "member",
        senderIsSelf: false,
        text: "hi",
        subject: null,
        reactionCount: null,
        ...overrides,
      });

      it("seeds participants and membership from stored messages", async () => {
        await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
        await mirror.upsertMessages([
          message("t1", "m1"),
          message("t1", "m2", {
            senderName: "Me Myself",
            senderProfileUrl: "https://www.linkedin.com/in/ACoAASelf0003/",
            senderIsSelf: true,
            senderHeadline: null,
          }),
        ]);

        const result = await mirror.backfillParticipantsFromMessages();
        expect(result.threads).toBe(1);
        expect(result.participants).toBe(2);

        const set = await mirror.getThreadParticipantSet("t1");
        expect(set.participants.map((p) => p.participantId)).toEqual([
          "ACoAAAda0001",
          "ACoAASelf0003",
        ]);
        const seeded = set.participants.find((p) => p.participantId === "ACoAAAda0001");
        expect(seeded?.name).toBe("Ada Lovelace");
        expect(seeded?.headline).toBe("Engineer");
        expect(seeded?.type).toBe("member");
        expect(set.participants.find((p) => p.participantId === "ACoAASelf0003")?.isSelf).toBe(
          true,
        );
      });

      it("a seeded thread is not marked as read — the seed is not an authoritative read", async () => {
        await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
        await mirror.upsertMessages([message("t1", "m1")]);

        await mirror.backfillParticipantsFromMessages();

        // Senders alone cannot prove membership: a lurker is invisible here, so
        // the set must not claim the authority of a real participant read.
        expect((await mirror.getThreadParticipantSet("t1")).lastReadAt).toBeNull();
      });

      it("skips a thread whose membership has already been read", async () => {
        await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
        // The authoritative read says Grace is the only member; Ada has since
        // left, even though her messages are still mirrored.
        await mirror.upsertThreadParticipants("t1", [grace]);
        await mirror.upsertMessages([message("t1", "m1")]);

        const result = await mirror.backfillParticipantsFromMessages();
        expect(result.threads).toBe(0);

        expect((await mirror.getThreadParticipants("t1")).map((p) => p.participantId)).toEqual([
          grace.participantId,
        ]);
      });

      it("is idempotent and never duplicates an account across threads", async () => {
        await mirror.upsertThreads([
          thread("t1", new Date("2026-08-19T20:00:00Z")),
          thread("t2", new Date("2026-08-18T20:00:00Z")),
        ]);
        await mirror.upsertMessages([message("t1", "m1"), message("t2", "m2")]);

        await mirror.backfillParticipantsFromMessages();
        await mirror.backfillParticipantsFromMessages();

        const accounts = testDb.db.all(
          sql`SELECT participant_id FROM linkedin_participants`,
        ) as Array<{ participant_id: string }>;
        expect(accounts.map((r) => r.participant_id)).toEqual(["ACoAAAda0001"]);
        expect(await mirror.getParticipantThreadIds("ACoAAAda0001")).toEqual(["t1", "t2"]);
      });

      it("keeps facts an authoritative read already learned", async () => {
        await mirror.upsertThreads([
          thread("t1", new Date("2026-08-19T20:00:00Z")),
          thread("t2", new Date("2026-08-18T20:00:00Z")),
        ]);
        // t1 was read properly and learned Ada's headline; t2 only has her
        // messages, which report a stale headline.
        await mirror.upsertThreadParticipants("t1", [{ ...ada, headline: "Countess of Lovelace" }]);
        await mirror.upsertMessages([message("t2", "m1", { senderHeadline: "Engineer" })]);

        await mirror.backfillParticipantsFromMessages();

        const t2 = await mirror.getThreadParticipants("t2");
        expect(t2[0]?.headline).toBe("Countess of Lovelace");
      });

      it("ignores senders whose profile URL carries no member id", async () => {
        await mirror.upsertThreads([thread("t1", new Date("2026-08-19T20:00:00Z"))]);
        await mirror.upsertMessages([
          // A vanity URL is a public handle, not the member id the participant
          // tables key on, so it must not become a participant_id.
          message("t1", "m1", { senderProfileUrl: "https://www.linkedin.com/in/ada-lovelace/" }),
          message("t1", "m2", { senderProfileUrl: null }),
          message("t1", "m3"),
        ]);

        const result = await mirror.backfillParticipantsFromMessages();
        expect(result.participants).toBe(1);
        expect((await mirror.getThreadParticipants("t1")).map((p) => p.participantId)).toEqual([
          "ACoAAAda0001",
        ]);
      });
    });
  });

  // A participant reads as a row: who they are, what was last said, and how
  // much of it there is. "What was said" is
  // the direct threads only — a timeline entry names no sender, so a group
  // thread's messages cannot be attributed to one of its members.
  describe("participant activity", () => {
    const ada = {
      participantId: "ACoAAAda0001",
      name: "Ada Lovelace",
      headline: "Engineer",
      type: "member",
      isSelf: false,
    };
    const grace = {
      participantId: "ACoAAGrace002",
      name: "Grace Hopper",
      headline: null,
      type: "member",
      isSelf: false,
    };
    const self = {
      participantId: "ACoAASelf0003",
      name: "Me Myself",
      headline: null,
      type: "member",
      isSelf: true,
    };

    const message = (
      threadId: string,
      messageId: string,
      at: string,
      text: string | null,
      overrides: { senderIsSelf?: boolean; subject?: string | null } = {},
    ) => ({
      messageId,
      threadId,
      sentAt: new Date(at),
      senderName: "Ada Lovelace",
      senderProfileUrl: `https://www.linkedin.com/in/${ada.participantId}/`,
      senderHeadline: null,
      senderType: "member",
      senderIsSelf: overrides.senderIsSelf ?? false,
      text,
      subject: overrides.subject ?? null,
      reactionCount: null,
    });

    const seconds = (at: string) => Math.floor(Date.parse(at) / 1000);

    const participantRow = async (participantId: string) => {
      const rows = await repo.listParticipants();
      const row = rows.find((r) => r.participantId === participantId);
      if (!row) throw new Error(`no participant row for ${participantId}`);
      return row;
    };

    beforeEach(async () => {
      await mirror.upsertThreads([
        thread("t-direct", new Date("2026-08-19T20:00:00Z")),
        thread("t-group", new Date("2026-08-20T20:00:00Z")),
      ]);
      await mirror.upsertThreadParticipants("t-direct", [ada, self]);
      await mirror.upsertThreadParticipants("t-group", [ada, grace, self]);
      await mirror.upsertMessages([
        message("t-direct", "m-1", "2026-08-19T10:00:00Z", "hello from the 1:1"),
        message("t-direct", "m-2", "2026-08-19T11:00:00Z", "on my way", { senderIsSelf: true }),
        message("t-group", "m-3", "2026-08-20T10:00:00Z", "hello everyone"),
      ]);
    });

    it("reports a direct thread's newest message, both directions counted", async () => {
      const row = await participantRow(ada.participantId);
      expect(row.lastMessageAt).toBe(seconds("2026-08-19T11:00:00Z"));
      expect(row.lastMessagePreview).toBe("on my way");
      expect(row.messageCount).toBe(2);
    });

    it("leaves a group thread out of a member's activity", async () => {
      // Grace is only ever on the group thread, so nothing is attributable to
      // her — the newer group message is not her news, and never Ada's either.
      expect(await participantRow(grace.participantId)).toMatchObject({
        lastMessageAt: null,
        lastMessagePreview: null,
        messageCount: 0,
      });
      const row = await participantRow(ada.participantId);
      expect(row.lastMessageAt).toBeLessThan(seconds("2026-08-20T10:00:00Z"));
    });

    it("counts a thread LinkedIn calls a group as one, whatever its membership says", async () => {
      // The flag gets a veto over the membership: a two-row participant set on
      // a thread the snapshot flagged as a group is a set that was read before
      // the rest of the members were.
      await mirror.upsertThreads([thread("t-flagged", new Date("2026-08-21T20:00:00Z"))]);
      await mirror.markThreadSynced("t-flagged", { isGroup: true });
      await mirror.upsertThreadParticipants("t-flagged", [grace, self]);
      await mirror.upsertMessages([
        message("t-flagged", "m-4", "2026-08-21T10:00:00Z", "in a group"),
      ]);

      expect((await participantRow(grace.participantId)).messageCount).toBe(0);
    });

    it("treats a thread with no snapshot as direct when only one member is on it", async () => {
      // `is_group` stays null until a thread snapshot reports one, and a thread
      // seeded from stored messages has membership but no snapshot. Reading the
      // flag alone would make every such thread nobody's history.
      const flag = testDb.db.all(
        sql`SELECT is_group AS isGroup FROM linkedin_threads WHERE thread_id = 't-direct'`,
      ) as Array<Record<string, unknown>>;
      expect(flag[0].isGroup).toBeNull();
      expect((await participantRow(ada.participantId)).messageCount).toBe(2);
    });

    it("falls back to the InMail subject when a message carries no text", async () => {
      await mirror.upsertMessages([
        message("t-direct", "m-5", "2026-08-19T12:00:00Z", null, { subject: "Role at Analytical" }),
      ]);
      expect((await participantRow(ada.participantId)).lastMessagePreview).toBe(
        "Role at Analytical",
      );
    });
  });

  describe("with two of Rome's accounts", () => {
    const thread = (threadId: string) => ({
      threadId,
      threadUrl: `https://www.linkedin.com/messaging/thread/${threadId}/`,
      unread: false,
    });
    const person = (participantId: string, isSelf = false, name = participantId) => ({
      participantId,
      name,
      type: "member",
      isSelf,
    });
    const said = (threadId: string, messageId: string) => ({
      threadId,
      messageId,
      senderIsSelf: false,
      sentAt: new Date(1_000_000),
      text: messageId,
    });

    it("keeps each account's chat with the same person apart", async () => {
      const work = repo.mirrorOf("work");
      await mirror.upsertThreads([thread("t-home")]);
      await mirror.upsertThreadParticipants("t-home", [person("me", true), person("ada")]);
      await mirror.markThreadSynced("t-home", { isGroup: false });
      await mirror.upsertMessages([said("t-home", "m1")]);
      await work.upsertThreads([thread("t-work")]);
      await work.upsertThreadParticipants("t-work", [person("boss", true), person("ada")]);
      await work.markThreadSynced("t-work", { isGroup: false });
      await work.upsertMessages([said("t-work", "m2")]);

      const texts = async (each: LinkedInMirror) =>
        (await each.fetchHistory(null, new Date(0))).map((message) => message.text);
      expect(await texts(mirror)).toEqual(["m1"]);
      expect(await texts(work)).toEqual(["m2"]);
      expect(await mirror.findReplyTarget({ participantId: "ada" })).toMatchObject({
        threadId: "t-home",
        selfParticipantId: "me",
      });
      expect(await work.findReplyTarget({ participantId: "ada" })).toMatchObject({
        threadId: "t-work",
        selfParticipantId: "boss",
      });
      expect(await work.findReplyTarget({ threadId: "t-home" })).toBeNull();
      expect(await work.getThreadCursors(["t-home"])).toEqual(new Map());
      expect(await work.getParticipantThreadIds("ada")).toEqual(["t-work"]);
    });

    it("lets one account's read of a thread leave the other's as it was", async () => {
      const work = repo.mirrorOf("work");
      for (const each of [mirror, work]) {
        await each.upsertThreads([thread("t")]);
        await each.upsertThreadParticipants("t", [person("ada"), person("grace")]);
      }
      await work.upsertThreadParticipants("t", [person("ada", true)]);

      expect(await mirror.getThreadParticipants("t")).toEqual([
        expect.objectContaining({ participantId: "ada", isSelf: false }),
        expect.objectContaining({ participantId: "grace" }),
      ]);
    });

    it("lists a person once, over both accounts, by their latest name", async () => {
      const work = repo.mirrorOf("work");
      await mirror.upsertThreads([thread("t-home")]);
      await mirror.upsertThreadParticipants("t-home", [
        person("me", true),
        person("ada", false, "Zoe Old"),
      ]);
      await mirror.upsertMessages([said("t-home", "m1")]);
      await testDb.db.run(sql`UPDATE linkedin_participants SET updated_at = 1000`);
      await work.upsertThreads([thread("t-work")]);
      await work.upsertThreadParticipants("t-work", [
        person("boss", true),
        person("ada", false, "Ada New"),
      ]);
      await work.upsertMessages([said("t-work", "m2")]);

      const people = (await repo.listParticipants()).filter((row) => !row.isSelf);
      expect(people).toEqual([
        expect.objectContaining({
          participantId: "ada",
          name: "Ada New",
          threadCount: 2,
          messageCount: 2,
        }),
      ]);
    });
  });
});

describe("linkedInMemberIdFromProfileUrl", () => {
  it("extracts the member id from the stored profile URL forms", () => {
    expect(linkedInMemberIdFromProfileUrl("https://www.linkedin.com/in/ACoAAAda0001/")).toBe(
      "ACoAAAda0001",
    );
    expect(
      linkedInMemberIdFromProfileUrl("https://www.linkedin.com/in/ACoAAAda0001?trk=messaging"),
    ).toBe("ACoAAAda0001");
    expect(linkedInMemberIdFromProfileUrl("/in/ACoAAAda0001/")).toBe("ACoAAAda0001");
  });

  it("returns null for anything that is not a member id", () => {
    expect(linkedInMemberIdFromProfileUrl("https://www.linkedin.com/in/ada-lovelace/")).toBeNull();
    expect(linkedInMemberIdFromProfileUrl("https://www.linkedin.com/company/acme/")).toBeNull();
    expect(linkedInMemberIdFromProfileUrl(null)).toBeNull();
    expect(linkedInMemberIdFromProfileUrl("")).toBeNull();
  });
});
