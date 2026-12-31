import { afterEach, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import type { PersistedCredential } from "./grant.js";
import { lacksPermission } from "./held-connections.js";
import { oauthDescriptor } from "./oauth/test-descriptor.js";
import { convertOlderGrants } from "./older-grants.js";
import { ConnectionRegistry } from "./registry.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";

const SCOPES = ["gmail.readonly", "gmail.send"].map((s) => `https://www.googleapis.com/auth/${s}`);
const profile = { subject: "me", email: "me@example.com" };
let close = () => {};
afterEach(() => close());

/** A Rome that boots on a grant an earlier version saved. */
async function boot(
  grant: { profile: Record<string, unknown>; scopes?: string[] },
  state: "authorized" | "degraded" = "authorized",
) {
  const test = createTestDb();
  close = test.close;
  const store = new DrizzleConnectionsRepository(test.db);
  const credential: PersistedCredential = {
    material: { kind: "inline", record: { accessToken: "t" } },
    expiresAt: "never",
    ...(grant.scopes && { scopes: grant.scopes }),
  };
  store.save(test.db, {
    id: "mail",
    connectionKind: "google",
    label: "Gmail",
    createdAt: new Date(0),
    grant: { state, credential, profile: grant.profile },
  });
  await convertOlderGrants(store);
  const registry = new ConnectionRegistry({ repository: store });
  registry.register(oauthDescriptor("google"));
  await registry.load();
  return {
    connection: registry.get("mail"),
    saved: (await store.grantOf("mail"))!,
    lacks: lacksPermission(registry.getDescriptor("google")!, registry.get("mail")),
  };
}

it("an account that allowed its tools still does after the upgrade", async () => {
  const { lacks, saved } = await boot({ profile: { ...profile, scopes: SCOPES } });
  expect(lacks).toBe(false);
  expect(saved.credential?.scopes).toEqual(SCOPES);
  // A Rome that goes back reads them here.
  expect(saved.profile?.scopes).toEqual(SCOPES);
});

it("a broken account keeps them too", async () => {
  const { connection } = await boot({ profile: { ...profile, scopes: SCOPES } }, "degraded");
  expect(connection.state()).toBe("broken");
  expect(connection.scopes).toEqual(SCOPES);
});

it("an account that left a permission out still lacks it", async () => {
  expect((await boot({ profile: { ...profile, scopes: SCOPES.slice(0, 1) } })).lacks).toBe(true);
  close();
  expect((await boot({ profile })).lacks).toBe(true);
});

it("what the credential says stands over an older profile", async () => {
  const { saved } = await boot({ profile: { ...profile, scopes: [] }, scopes: SCOPES });
  expect(saved.credential?.scopes).toEqual(SCOPES);
});
