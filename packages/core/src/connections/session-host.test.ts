// What an open account may tell Rome, over the real registry and store.

import { afterEach, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { ConnectionRegistry } from "./registry.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import type { AccountSession, SessionHost } from "./service.js";
import { shopifyCase } from "./shopify/test-case.js";
import { signedInAccounts } from "./signed-in-accounts.js";

let close = () => {};
afterEach(() => close());

async function connected() {
  const test = createTestDb();
  close = test.close;
  const hosts: SessionHost[] = [];
  const sessions: AccountSession[] = [];
  const descriptor = shopifyCase.descriptor();
  const service = descriptor.service!;
  const registry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(test.db),
  });
  registry.register({
    ...descriptor,
    service: {
      ...service,
      open(account, credential, host) {
        hosts.push(host);
        const session = service.open(account, credential, host);
        sessions.push(session);
        return session;
      },
    },
  } as typeof descriptor);
  const { credential, profile } = shopifyCase.account("first");
  const { id } = await registry.giveGrant("shopify", undefined, "store", credential, profile, {
    newConnection: true,
  });
  const saved = async () => (await registry.grantOf(id))?.profile;
  return { registry, hosts, sessions, id, profile, saved, accounts: signedInAccounts(registry) };
}

it("a session corrects its account's profile and goes on", async () => {
  const { registry, hosts, sessions, id, profile, saved } = await connected();
  const next = { ...profile, scopes: ["read_products"] };
  hosts[0].saveProfile(next);
  // The next call and the next card read it at once.
  expect(registry.get(id).account.profile).toEqual(next);
  expect(await saved()).toEqual(next);
  expect(registry.get(id).state()).toBe("working");
  expect(sessions).toHaveLength(1);
});

it("a session never names another account", async () => {
  const { hosts, profile, saved } = await connected();
  const other = shopifyCase.account("second").profile;
  expect(() => hosts[0].saveProfile(other)).toThrow("another account");
  expect(await saved()).toEqual(profile);
});

it("a closed session saves nothing", async () => {
  const { registry, hosts, id, profile, saved } = await connected();
  const { credential } = shopifyCase.account("first");
  await registry.giveGrant("shopify", id, "store", credential, profile);
  expect(hosts).toHaveLength(2);
  hosts[0].saveProfile({ ...profile, scopes: ["stale"] });
  expect(await saved()).toEqual(profile);
});
