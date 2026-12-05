import { afterEach, describe, expect, it } from "@rstest/core";
import { AccountProfilesRepository } from "../../db/repositories/account-profiles.js";
import { createIdentity, ROME_CLOUD_EMAIL_PLATFORM } from "../../identity/identity.js";
import { createTestDb, type TestDb } from "../../test/db.js";
import { SLACK_LINK_ANSWERS, slackAccounts } from "./slack-accounts.js";

const PICTURE = "https://avatars.slack-edge.com/2026/mei_512.png";

describe("the Slack accounts people connect in Settings → Team", () => {
  let testDb: TestDb | undefined;
  afterEach(() => {
    testDb?.close();
    testDb = undefined;
  });

  async function setup() {
    testDb = createTestDb();
    const identity = createIdentity(testDb.db);
    const accounts = slackAccounts(testDb.db, new AccountProfilesRepository(testDb.db));
    const mei = await identity.createPerson({
      accounts: [{ platform: ROME_CLOUD_EMAIL_PLATFORM, accountId: "mei@example.test" }],
    });
    const lin = await identity.createPerson({ accounts: [] });
    return { identity, accounts, mei, lin };
  }

  const link = (personId: string, teamId = "T1", userId = "U1") => ({
    personId,
    teamId,
    userId,
    name: "Mei Lin",
    avatarUrl: PICTURE,
  });

  it("records the account under its workspace, as a message's sender carries it", async () => {
    const { identity, accounts, mei } = await setup();
    expect(await accounts.linked(link(mei.id))).toBe(SLACK_LINK_ANSWERS.added);
    expect((await identity.personOf({ platform: "slack", accountId: "T1/U1" }))?.id).toBe(mei.id);
    const account = { userId: "U1", name: "Mei Lin", avatarUrl: PICTURE };
    expect(await accounts.of(mei.id, "T1")).toEqual(account);
    expect(await accounts.byEmail(["mei@example.test", "nobody@example.test"], "T1")).toEqual({
      "mei@example.test": account,
    });
  });

  it("keeps a person's account in each workspace apart", async () => {
    const { accounts, mei } = await setup();
    await accounts.linked(link(mei.id, "T1", "U1"));
    await accounts.linked(link(mei.id, "T2", "U9"));
    expect((await accounts.of(mei.id, "T1"))?.userId).toBe("U1");
    expect((await accounts.of(mei.id, "T2"))?.userId).toBe("U9");
    expect(await accounts.of(mei.id, "T3")).toBeNull();
    expect(await accounts.unlinked(mei.id, "T1")).toBe(true);
    expect(await accounts.of(mei.id, "T1")).toBeNull();
    expect((await accounts.of(mei.id, "T2"))?.userId).toBe("U9");
  });

  it("keeps one account a workspace: the one connected last, and Disconnect leaves none", async () => {
    const { identity, accounts, mei } = await setup();
    await accounts.linked(link(mei.id, "T1", "U1"));
    await accounts.linked(link(mei.id, "T1", "U2"));
    expect((await accounts.of(mei.id, "T1"))?.userId).toBe("U2");
    expect(await identity.personOf({ platform: "slack", accountId: "T1/U1" })).toBeNull();
    expect(await accounts.unlinked(mei.id, "T1")).toBe(true);
    expect(await accounts.of(mei.id, "T1")).toBeNull();
    expect(await identity.personOf({ platform: "slack", accountId: "T1/U2" })).toBeNull();
  });

  it("keeps the person's account when the new one belongs to someone else", async () => {
    const { accounts, mei, lin } = await setup();
    await accounts.linked(link(lin.id, "T1", "U2"));
    await accounts.linked(link(mei.id, "T1", "U1"));
    expect(await accounts.linked(link(mei.id, "T1", "U2"))).toBe(SLACK_LINK_ANSWERS.taken);
    expect((await accounts.of(mei.id, "T1"))?.userId).toBe("U1");
  });

  it("leaves an account that belongs to someone else theirs", async () => {
    const { identity, accounts, mei, lin } = await setup();
    await accounts.linked(link(mei.id));
    expect(await accounts.linked(link(lin.id))).toBe(SLACK_LINK_ANSWERS.taken);
    expect((await identity.personOf({ platform: "slack", accountId: "T1/U1" }))?.id).toBe(mei.id);
    expect(await accounts.unlinked(lin.id, "T1")).toBe(false);
    expect(await accounts.of(mei.id, "T1")).not.toBeNull();
  });

  it("says nothing for a person this Rome no longer knows", async () => {
    const { accounts } = await setup();
    expect(await accounts.linked(link("gone"))).toBeNull();
  });
});
