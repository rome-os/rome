import { afterEach, describe, expect, it } from "@rstest/core";
import { AccountProfilesRepository } from "../db/repositories/account-profiles.js";
import { createIdentity } from "../identity/identity.js";
import { createTestDb, type TestDb } from "../test/db.js";
import { GITHUB, githubAccounts } from "./github-accounts.js";

const OCTOCAT = { userId: "583231", login: "octocat", name: "The Octocat", avatarUrl: null };

describe("the GitHub accounts people show in Settings → Team", () => {
  let testDb: TestDb | undefined;
  afterEach(() => {
    testDb?.close();
    testDb = undefined;
  });

  async function setup() {
    testDb = createTestDb();
    const identity = createIdentity(testDb.db);
    const accounts = githubAccounts(testDb.db, new AccountProfilesRepository(testDb.db));
    const mei = await identity.createPerson({ accounts: [] });
    const lin = await identity.createPerson({ accounts: [] });
    return { identity, accounts, mei, lin };
  }

  it("records the account as the person's, with the login GitHub gave", async () => {
    const { identity, accounts, mei } = await setup();
    expect(await accounts.linked(mei.id, OCTOCAT)).toBe("added");
    expect((await identity.personOf({ platform: GITHUB, accountId: "583231" }))?.id).toBe(mei.id);
    expect(await accounts.of(mei.id)).toEqual(OCTOCAT);
  });

  it("leaves an account with someone else when another person shows it", async () => {
    const { accounts, mei, lin } = await setup();
    await accounts.linked(mei.id, OCTOCAT);
    expect(await accounts.linked(lin.id, OCTOCAT)).toBe("taken");
    expect(await accounts.of(lin.id)).toBeNull();
    expect((await accounts.of(mei.id))?.login).toBe("octocat");
  });

  it("refuses an id that is not GitHub's", async () => {
    const { accounts, mei } = await setup();
    expect(await accounts.linked(mei.id, { ...OCTOCAT, userId: "octocat" })).toBe("taken");
    expect(await accounts.of(mei.id)).toBeNull();
  });

  it("says when the person is gone", async () => {
    const { accounts } = await setup();
    expect(await accounts.linked("no-such-person", OCTOCAT)).toBe("unknown_person");
  });

  it("makes the person's account belong to nobody", async () => {
    const { identity, accounts, mei } = await setup();
    await accounts.linked(mei.id, OCTOCAT);
    expect(await accounts.unlinked(mei.id)).toBe(true);
    expect(await accounts.of(mei.id)).toBeNull();
    expect(await identity.personOf({ platform: GITHUB, accountId: "583231" })).toBeNull();
    expect(await accounts.unlinked(mei.id)).toBe(false);
  });
});
