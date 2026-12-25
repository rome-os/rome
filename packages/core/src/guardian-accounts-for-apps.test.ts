// The guardian's accounts an app reads through `ctx.access`, as the host
// builds it: who the guardian is from Access, their accounts from Identity.

import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { guardianSeatCreated, memberContext, seatAccounts } from "./access/application/members.js";
import { ownAccountConnected } from "./access/application/own-account-connect.js";
import { appAccess } from "./apps/app-access-port.js";
import {
  accountCodeContext,
  accountCodeIssued,
  accountCodeRedeemed,
} from "./identity/application/account-codes.js";
import { createIdentity } from "./identity/identity.js";
import { createTestDb, type TestDb } from "./test/db.js";

const SIGN_IN = { platform: "rome-cloud-email", id: "owner@example.com" };
// The mail account the sign-in gives.
const MAIL = { platform: "email", id: "owner@example.com" };

describe("the guardian's accounts as apps read them", () => {
  let testDb: TestDb;
  let guardianId: string;

  beforeEach(async () => {
    testDb = createTestDb();
    const { db } = testDb;
    const seat = { accounts: seatAccounts({ email: SIGN_IN.id }) };
    guardianId = (await guardianSeatCreated(memberContext(db), seat)).id;
  });
  afterEach(() => testDb.close());

  const guardianAccounts = () => appAccess(testDb.db).guardianAccounts();

  it("answers the guardian's accounts on two platforms", async () => {
    const identity = createIdentity(testDb.db);
    await identity.addAccount(guardianId, { platform: "slack", accountId: "T1/U1" });
    await identity.addAccount(guardianId, { platform: "telegram", accountId: "42" });
    const today = [
      { platform: "slack", id: "T1/U1" },
      { platform: "telegram", id: "42" },
      SIGN_IN,
      MAIL,
    ];

    expect(await guardianAccounts()).toEqual(expect.arrayContaining(today));
    expect(await guardianAccounts()).toHaveLength(today.length);
  });

  it("answers an account added with a code and an agent's account", async () => {
    const codes = accountCodeContext(testDb.db);
    const { code } = await accountCodeIssued(codes, guardianId);
    await accountCodeRedeemed(codes, code, { platform: "discord", accountId: "d-7" });
    await createIdentity(testDb.db).addAccount(guardianId, {
      platform: "agents",
      accountId: "ep-atlas",
    });

    expect(await guardianAccounts()).toEqual(
      expect.arrayContaining([
        { platform: "discord", id: "d-7" },
        { platform: "agents", id: "ep-atlas" },
      ]),
    );
  });

  it("tells an account only connecting says is theirs, until a code says so too", async () => {
    const connect = async (accountId: string) =>
      testDb.db.transaction(
        await ownAccountConnected().prepare({ platform: "telegram", accountId }),
      );
    const redeem = async (accountId: string) => {
      const codes = accountCodeContext(testDb.db);
      const { code } = await accountCodeIssued(codes, guardianId);
      await accountCodeRedeemed(codes, code, { platform: "telegram", accountId });
    };
    const onTelegram = async () =>
      (await guardianAccounts()).filter(({ platform }) => platform === "telegram");
    await redeem("1");
    await connect("1");
    await connect("2");
    expect(await onTelegram()).toEqual([
      { platform: "telegram", id: "2", byConnecting: true },
      { platform: "telegram", id: "1" },
    ]);

    await redeem("2");
    await connect("2");
    expect(await onTelegram()).toEqual([
      { platform: "telegram", id: "2" },
      { platform: "telegram", id: "1" },
    ]);
  });

  it("puts the account given last first, so a stale id on the same platform does not win", async () => {
    const identity = createIdentity(testDb.db);
    await identity.addAccount(guardianId, { platform: "wechat", accountId: "wx-1-old" });
    await identity.addAccount(guardianId, { platform: "wechat", accountId: "wx-2-new" });

    const wechat = (await guardianAccounts()).find((account) => account.platform === "wechat");
    expect(wechat).toEqual({ platform: "wechat", id: "wx-2-new" });
  });

  it("answers no accounts while Rome has no guardian", async () => {
    const empty = createTestDb();
    expect(await appAccess(empty.db).guardianAccounts()).toEqual([]);
    empty.close();
  });
});
