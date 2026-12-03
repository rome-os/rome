import { afterEach, describe, expect, it } from "@rstest/core";
import { AccountProfilesRepository } from "../../db/repositories/account-profiles.js";
import { createTestDb, type TestDb } from "../../test/db.js";
import { createIdentity, ROME_CLOUD_EMAIL_PLATFORM } from "../../identity/identity.js";
import { DISCORD_LINK_ANSWERS, discordAccounts } from "./discord-accounts.js";

const MEI = "100000000000000001";

describe("the Discord accounts people connect in Settings → Team", () => {
  let testDb: TestDb | undefined;
  afterEach(() => {
    testDb?.close();
    testDb = undefined;
  });

  async function setup() {
    testDb = createTestDb();
    const identity = createIdentity(testDb.db);
    const accounts = discordAccounts(testDb.db, new AccountProfilesRepository(testDb.db));
    const mei = await identity.createPerson({
      accounts: [{ platform: ROME_CLOUD_EMAIL_PLATFORM, accountId: "mei@example.test" }],
    });
    const lin = await identity.createPerson({ accounts: [] });
    return { identity, accounts, mei, lin };
  }

  const link = (personId: string) => ({
    personId,
    userId: MEI,
    username: "mei",
    globalName: "Mei Lin",
    avatarUrl:
      "https://cdn.discordapp.com/avatars/100000000000000001/0123456789abcdef0123456789abcdef.png?size=64",
  });

  it("records the account as the person's, with the name and avatar it showed", async () => {
    const { identity, accounts, mei } = await setup();
    expect(await accounts.linked(link(mei.id))).toBe(DISCORD_LINK_ANSWERS.added);
    expect((await identity.personOf({ platform: "discord", accountId: MEI }))?.id).toBe(mei.id);
    const account = {
      userId: MEI,
      name: "Mei Lin",
      avatarUrl:
        "https://cdn.discordapp.com/avatars/100000000000000001/0123456789abcdef0123456789abcdef.png?size=64",
    };
    expect(await accounts.of(mei.id)).toEqual(account);
    expect(await accounts.byEmail(["mei@example.test", "nobody@example.test"])).toEqual({
      "mei@example.test": account,
    });
  });

  it("leaves an account that belongs to someone else theirs", async () => {
    const { identity, accounts, mei, lin } = await setup();
    await accounts.linked(link(mei.id));
    expect(await accounts.linked(link(lin.id))).toBe(DISCORD_LINK_ANSWERS.taken);
    expect((await identity.personOf({ platform: "discord", accountId: MEI }))?.id).toBe(mei.id);
  });

  it("says nothing for a person this Rome no longer knows", async () => {
    const { accounts } = await setup();
    expect(await accounts.linked(link("gone"))).toBeNull();
  });

  it("forgets only the person's own account", async () => {
    const { identity, accounts, mei, lin } = await setup();
    await accounts.linked(link(mei.id));
    await accounts.unlinked(lin.id, MEI);
    expect(await accounts.of(mei.id)).not.toBeNull();
    await accounts.unlinked(mei.id, MEI);
    expect(await accounts.of(mei.id)).toBeNull();
    expect(await identity.personOf({ platform: "discord", accountId: MEI })).toBeNull();
  });
});
