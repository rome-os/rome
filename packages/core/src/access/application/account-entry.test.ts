import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { sql } from "drizzle-orm";
import { guardianAuth } from "../../db/schema.js";
import { entrance } from "../../participation/entrance.js";
import { createTestDb, type TestDb } from "../../test/db.js";
import { VisitorProfilesRepository } from "../visitor-profiles.js";
import { accountEntry, accountEntryPort } from "./account-entry.js";
import {
  guardianSeatCreated,
  inviteMember,
  memberContext,
  removeMember,
  seatAccounts,
} from "./members.js";

const OWNER = { platform: "slack", id: "T1:U0" };
const ADA = { platform: "slack", id: "T1:U2" };
const GUARDIAN = { kind: "guardian", userId: "owner", via: "account" } as const;

describe("accountEntry", () => {
  let testDb: TestDb;
  beforeEach(async () => {
    testDb = createTestDb();
    const ctx = memberContext(testDb.db);
    await testDb.db
      .insert(guardianAuth)
      .values({ id: "seat", userId: "owner", passwordHash: "", createdAt: new Date() });
    await guardianSeatCreated(ctx, {
      accounts: [{ platform: OWNER.platform, accountId: OWNER.id }],
    });
    const ada = await inviteMember(ctx, "ada@example.com");
    await ctx.identity.addAccount(ada.id, { platform: ADA.platform, accountId: ADA.id });
  });
  afterEach(() => testDb.close());

  const enter = (account: { platform: string; id: string; installation?: string }) =>
    accountEntry({ db: testDb.db })(account);

  it("lets in the guardian as their seat", async () => {
    expect(await enter(OWNER)).toEqual({ kind: "entered", person: GUARDIAN });
  });

  it("lets in a member as their sign-in, and refuses one whose sign-in it cannot find", async () => {
    expect(await enter(ADA)).toEqual({ kind: "refused" });
    await new VisitorProfilesRepository(testDb.db).record("cloud-ada", {
      email: "Ada@Example.com",
      avatarUrl: null,
    });
    expect(await enter(ADA)).toEqual({
      kind: "entered",
      person: { kind: "visitor", accountId: "cloud-ada", email: "ada@example.com" },
    });
  });

  it("stops letting in a member who was removed", async () => {
    await removeMember(memberContext(testDb.db), "ada@example.com");
    expect(await enter(ADA)).toEqual({ kind: "unknown" });
  });

  it("lets in an agent's account the guardian holds, as the guardian", async () => {
    const agent = { platform: "agents", id: "dot" };
    expect(await enter(agent)).toEqual({ kind: "unknown" });
    const { identity } = memberContext(testDb.db);
    const owner = await identity.personOf({ platform: OWNER.platform, accountId: OWNER.id });
    await identity.addAccount(owner?.id ?? "", { platform: agent.platform, accountId: agent.id });
    expect(await enter(agent)).toEqual({ kind: "entered", person: GUARDIAN });
  });

  it("refuses an account whose person has no role", async () => {
    const { identity } = memberContext(testDb.db);
    await identity.createPerson({ accounts: [{ platform: "slack", accountId: "T1:U8" }] });
    expect(await enter({ platform: "slack", id: "T1:U8" })).toEqual({ kind: "refused" });
  });

  it("knows nobody by an account no person holds", async () => {
    expect(await enter({ platform: "slack", id: "T1:U9" })).toEqual({ kind: "unknown" });
    expect(await enter({ platform: "email", id: "zed@example.com" })).toEqual({ kind: "unknown" });
  });

  describe("in a community", () => {
    const TRUSTED = "installation-trusted";
    const TAO = { platform: "discord", id: "D9", installation: TRUSTED };
    beforeEach(() => memberContext(testDb.db).access.trust(TRUSTED));

    it("counts an account nobody holds with the default role of a trusted installation", async () => {
      expect(await enter(TAO)).toEqual({
        kind: "community",
        account: {
          kind: "community",
          account: { platform: "discord", id: "D9" },
          installationId: TRUSTED,
          role: "member",
        },
      });
    });

    it("knows nobody by an account of an installation nobody trusted, or of none", async () => {
      expect(await enter({ ...TAO, installation: "installation-other" })).toEqual({
        kind: "unknown",
      });
      expect(await enter({ platform: "discord", id: "D9" })).toEqual({ kind: "unknown" });
    });

    it("knows nobody by the account from the next message after trust stops", async () => {
      await memberContext(testDb.db).access.stopTrusting(TRUSTED);
      expect(await enter(TAO)).toEqual({ kind: "unknown" });
    });

    it("lets in a person with a role as that person, and refuses one with none", async () => {
      expect(await enter({ ...OWNER, installation: TRUSTED })).toEqual({
        kind: "entered",
        person: GUARDIAN,
      });
      const { identity } = memberContext(testDb.db);
      await identity.createPerson({ accounts: [{ platform: "slack", accountId: "T1:U8" }] });
      expect(await enter({ platform: "slack", id: "T1:U8", installation: TRUSTED })).toEqual({
        kind: "refused",
      });
    });

    it("refuses an account no one verified", async () => {
      expect(
        await enter({
          platform: "email",
          id: "unauthenticated:tao@example.com",
          installation: TRUSTED,
        }),
      ).toEqual({ kind: "refused" });
    });

    it("refuses when whether the installation is trusted cannot be read", async () => {
      testDb.db.run(sql`DROP TABLE trusted_installations`);
      expect(await enter(TAO)).toEqual({ kind: "refused" });
    });

    it("lets a community account in as itself, so its message, command and press run as it", async () => {
      const door = entrance(accountEntryPort({ db: testDb.db }));
      const tao = {
        kind: "community",
        account: { platform: "discord", id: "D9" },
        installationId: TRUSTED,
        role: "member",
      };
      expect(await door.message(TAO)).toEqual({ kind: "entered", person: tao });
      const ranBy: unknown[] = [];
      const commands = door.commands("discord", {
        ran: async (_command: { sender: { accountId: string; installation?: string } }, by) => {
          ranBy.push(by);
          return "Stopped.";
        },
        suggest: async () => [],
      });
      expect(await commands.ran({ sender: { accountId: "D9", installation: TRUSTED } })).toBe(
        "Stopped.",
      );
      const pressedBy: unknown[] = [];
      expect(await door.press(TAO, async (by) => void pressedBy.push(by))).toBe(true);
      expect(ranBy).toEqual([tao]);
      expect(pressedBy).toEqual([tao]);
    });
  });

  it("refuses an account no one named or verified", async () => {
    const { identity } = memberContext(testDb.db);
    const owner = await identity.personOf({ platform: OWNER.platform, accountId: OWNER.id });
    await identity.addAccount(owner?.id ?? "", {
      platform: "email",
      accountId: "unauthenticated:owner@example.com",
    });
    for (const account of [
      { platform: "email", id: "unauthenticated:owner@example.com" },
      { platform: "email", id: " Unauthenticated:Owner@example.com" },
      { platform: "slack", id: " " },
      { platform: "", id: OWNER.id },
    ]) {
      expect(await enter(account)).toEqual({ kind: "refused" });
    }
  });

  it("refuses when no answer can be had", async () => {
    // A database whose reads fail.
    const db = new Proxy(testDb.db, {
      get: (target, name) =>
        name === "select"
          ? () => {
              throw new Error("unavailable");
            }
          : Reflect.get(target, name),
    });
    const asked = accountEntry({ db });
    expect(await asked({ platform: "slack", id: "T1:U9" })).toEqual({ kind: "refused" });
  });
});

describe("accountEntry for mail from a sign-in's address", () => {
  let testDb: TestDb;
  beforeEach(async () => {
    testDb = createTestDb();
    const ctx = memberContext(testDb.db);
    await testDb.db.insert(guardianAuth).values({
      id: "seat",
      userId: "owner",
      passwordHash: "",
      email: "owner@example.com",
      createdAt: new Date(),
    });
    await guardianSeatCreated(ctx, { accounts: seatAccounts({ email: "Owner@Example.com" }) });
    await inviteMember(ctx, "ada@example.com");
    await new VisitorProfilesRepository(testDb.db).record("cloud-ada", {
      email: "ada@example.com",
      avatarUrl: null,
    });
  });
  afterEach(() => testDb.close());

  const enter = (id: string) => accountEntry({ db: testDb.db })({ platform: "email", id });

  it("lets in the guardian and a member by the address each signs in with", async () => {
    expect(await enter("owner@example.com")).toEqual({ kind: "entered", person: GUARDIAN });
    expect(await enter("ADA@example.com")).toEqual({
      kind: "entered",
      person: { kind: "visitor", accountId: "cloud-ada", email: "ada@example.com" },
    });
  });

  it("stops letting a member's address in once they are removed", async () => {
    await removeMember(memberContext(testDb.db), "ada@example.com");
    expect(await enter("ada@example.com")).toEqual({ kind: "unknown" });
  });

  it("knows nobody by another address, a tagged form of a sign-in's, or mail that failed authentication", async () => {
    expect(await enter("ada.other@example.com")).toEqual({ kind: "unknown" });
    expect(await enter("ada+news@example.com")).toEqual({ kind: "unknown" });
    expect(await enter("unauthenticated:ada@example.com")).toEqual({ kind: "refused" });
  });
});
