import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import { createTestDb } from "../../test/db.js";
import { oauthDescriptor } from "../oauth/test-descriptor.js";
import { grantProfileFromBundle, importProviderBundle } from "../providers-import.js";
import { ConnectionRegistry } from "../registry.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import { signedInAccounts } from "../signed-in-accounts.js";

const fetch = rs.fn();
beforeEach(() => {
  rs.stubGlobal("fetch", fetch);
});
afterEach(() => {
  rs.unstubAllGlobals();
  fetch.mockReset();
});

const bundle = { accessToken: "token" };
const signedIn = { subject: "s", displayName: "Yu" };
const recorded = (account: unknown) => grantProfileFromBundle("microsoft", bundle, account);

it("records the mailbox's own address for an account whose sign-in gave no email", async () => {
  fetch.mockImplementation(async () =>
    Response.json({ mail: null, userPrincipalName: "Yu@Example.com" }),
  );
  for (const email of [undefined, null, ""])
    expect(await recorded({ ...signedIn, email })).toEqual({
      ...signedIn,
      email: "yu@example.com",
    });
});

it("asks nothing when the sign-in gave an email", async () => {
  const account = { ...signedIn, email: "yu@example.com" };
  expect(await recorded(account)).toEqual(account);
  expect(fetch).not.toHaveBeenCalled();
});

it("shows the address of an account that a redeem connects, and connects none without it", async () => {
  const test = createTestDb();
  const registry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(test.db),
  });
  registry.register(oauthDescriptor("microsoft"));
  const redeem = () => importProviderBundle(registry, "microsoft", bundle, signedIn);

  fetch.mockResolvedValueOnce(Response.json({}, { status: 403 }));
  await expect(redeem()).rejects.toThrow("did not say which address");
  fetch.mockRejectedValueOnce(new TypeError("offline"));
  await expect(redeem()).rejects.toThrow("did not say which address");
  expect(signedInAccounts(registry).all()).toEqual([]);

  fetch.mockResolvedValue(Response.json({ mail: "yu@example.com" }));
  await redeem();
  expect(signedInAccounts(registry).all()).toMatchObject([{ account: "yu@example.com" }]);
  test.close();
});
