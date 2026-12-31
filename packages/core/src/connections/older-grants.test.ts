import { afterEach, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { createDiscordAppDescriptor } from "./kinds/discord-app/descriptor.js";
import { makeDiscordDescriptor } from "./kinds/discord/descriptor.js";
import { makeEmailDescriptor } from "./kinds/email/descriptor.js";
import { domainOfGrant } from "./platform.js";
import { createFeishuDescriptor } from "./kinds/feishu/descriptor.js";
import { createLineDescriptor } from "./kinds/line/descriptor.js";
import { createLinkedInDescriptor } from "./kinds/linkedin/descriptor.js";
import { makeSlackAppDescriptor } from "./kinds/slack-app/descriptor.js";
import { makeTelegramDescriptor } from "./kinds/telegram/descriptor.js";
import { makeTelegramUserDescriptor } from "./kinds/telegram-user/descriptor.js";
import { createWhatsAppDescriptor } from "./kinds/whatsapp/descriptor.js";
import type { Account, ConnectionDescriptor } from "./types.js";
import type { PersistedCredential } from "./grant.js";
import { lacksPermission } from "./held-connections.js";
import { oauthDescriptor } from "./oauth/test-descriptor.js";
import { convertOlderGrants } from "./older-grants.js";
import { ConnectionRegistry } from "./registry.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";

// The factories only keep what they are given.
const stub = {} as never;
const SCOPES = ["gmail.readonly", "gmail.send"].map((s) => `https://www.googleapis.com/auth/${s}`);
const profile = { subject: "me", email: "me@example.com" };
let close = () => {};
afterEach(() => close());

const at = "2026-01-01T00:00:00.000Z";
const person = { displayName: "Yu", email: "yu@acme.com", avatarUrl: "https://a/y.png" };

/** For each kind, the profile an earlier version saved and the account it is. The
 *  name is what routines have stored, so it never changes. */
const OLDER: [ConnectionDescriptor, Record<string, unknown>, Account][] = [
  [
    oauthDescriptor("github"),
    { subject: "42", login: "yu", ...person },
    { id: "42", name: "yu", handle: "yu", ...person },
  ],
  [
    oauthDescriptor("github_app"),
    { subject: "42", login: "yu" },
    { id: "42", name: "yu", handle: "yu" },
  ],
  [
    oauthDescriptor("google"),
    { subject: "s", ...person },
    { id: "s", name: "yu@acme.com", ...person },
  ],
  [
    oauthDescriptor("microsoft"),
    { subject: "s", email: "yu@acme.com" },
    { id: "s", name: "yu@acme.com", email: "yu@acme.com" },
  ],
  [
    oauthDescriptor("shopify"),
    { login: "acme.myshopify.com", displayName: "Acme" },
    {
      id: "acme.myshopify.com",
      name: "acme.myshopify.com",
      handle: "acme.myshopify.com",
      displayName: "Acme",
    },
  ],
  [
    oauthDescriptor("notion"),
    { subject: "bot", workspaceId: "w", userId: "u", login: "Acme", ...person },
    { id: "w:u", name: "Acme (yu@acme.com)", handle: "Acme", ...person },
  ],
  [
    oauthDescriptor("notion"),
    { subject: "bot", login: "Acme", displayName: "Yu" },
    { id: "bot", name: "Acme (Yu)", handle: "Acme", displayName: "Yu" },
  ],
  [
    makeSlackAppDescriptor(stub),
    { teamId: "T1", botUserId: "U1", workspaceName: "Acme" },
    { id: "T1/U1", name: "Acme (T1)", displayName: "Rome (Acme)" },
  ],
  [
    createDiscordAppDescriptor(stub),
    { botId: "9", botUsername: "Rome" },
    { id: "9", name: "Rome", displayName: "Rome" },
  ],
  [
    makeDiscordDescriptor(stub),
    { botId: "9", botUsername: "rome" },
    { id: "9", name: "rome", handle: "rome" },
  ],
  [
    makeTelegramDescriptor(),
    { botId: "42", botUsername: "@rome_bot" },
    { id: "42", name: "@rome_bot", handle: "@rome_bot" },
  ],
  [
    makeTelegramUserDescriptor(),
    { userId: "7", username: "@yu", displayName: "Yu", phoneNumber: "+1555", connectedAt: at },
    { id: "7", name: "@yu", handle: "@yu", displayName: "Yu" },
  ],
  [
    makeTelegramUserDescriptor(),
    { userId: "7", displayName: "Yu" },
    { id: "7", name: "Yu", displayName: "Yu" },
  ],
  [
    createFeishuDescriptor(stub),
    { appId: "cli_a", domain: "lark", botName: "Rome" },
    { id: "cli_a", name: "Rome (cli_a)", handle: "cli_a", displayName: "Rome" },
  ],
  [
    createLineDescriptor(stub),
    { botUserId: "U2", basicId: "@rome", displayName: "Rome" },
    { id: "U2", name: "@rome", handle: "@rome", displayName: "Rome" },
  ],
  [
    createLinkedInDescriptor(stub),
    { plainId: "11", publicId: "yu-z", displayName: "Yu", connectedAt: at },
    { id: "11", name: "yu-z", handle: "yu-z", displayName: "Yu" },
  ],
  [
    createWhatsAppDescriptor(stub),
    { jid: "1555@s.whatsapp.net", phoneNumber: "1555" },
    { id: "1555@s.whatsapp.net", name: "+1555", handle: "+1555" },
  ],
  [
    makeEmailDescriptor(stub),
    { address: "me@romeos.cc" },
    { id: "me@romeos.cc", name: "me@romeos.cc", handle: "me@romeos.cc", email: "me@romeos.cc" },
  ],
];

it.each(
  OLDER.map(
    ([descriptor, stored, account]) =>
      [descriptor.connectionKind, { descriptor, stored, account }] as const,
  ),
)("a %s account keeps its id and its name, also where its record has a field unknown now", async (_kind, {
  descriptor,
  stored,
  account,
}) => {
  const { saved } = await boot({ profile: stored }, "authorized", descriptor);
  expect(saved.account).toEqual(account);
  close();
  const odd = await boot({ profile: { ...stored, unknown: 1 } }, "authorized", descriptor);
  expect(odd.saved.account?.id).toBe(account.id);
});

it("takes the account an earlier version signed in to again", async () => {
  const { store, registry } = await boot({ profile });
  await store.update("mail", (current) => ({
    ...current,
    grant: { ...current.grant, profile: { ...profile, displayName: "Yu" } },
  }));
  await convertOlderGrants(store, registry);
  expect((await store.grantOf("mail"))?.account?.displayName).toBe("Yu");
});

it("keeps no account once an earlier version signed in without a profile", async () => {
  const { store, registry } = await boot({ profile });
  await store.update("mail", (current) => ({
    ...current,
    grant: { ...current.grant, profile: undefined, reaches: undefined },
  }));
  await convertOlderGrants(store, registry);
  expect((await store.grantOf("mail"))?.account).toBeUndefined();
});

/** A Rome that boots on a grant an earlier version saved. */
async function boot(
  grant: { profile: Record<string, unknown>; scopes?: string[] },
  state: "authorized" | "degraded" = "authorized",
  descriptor = oauthDescriptor("google"),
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
    connectionKind: descriptor.connectionKind,
    label: "Gmail",
    createdAt: new Date(0),
    grant: { state, credential, profile: grant.profile },
  });
  const registry = new ConnectionRegistry({ repository: store });
  registry.register(descriptor);
  await convertOlderGrants(store, registry);
  await registry.load({ deferCapabilities: true });
  return {
    store,
    registry,
    connection: registry.get("mail"),
    saved: (await store.grantOf("mail"))!,
    lacks: lacksPermission(descriptor, registry.get("mail")),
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

it("a domain that only the profile says moves to the credential", async () => {
  const lark = { appId: "cli_1", domain: "lark" };
  const { saved } = await boot({ profile: lark }, "authorized", createFeishuDescriptor(stub));
  expect(saved.credential?.material.record.domain).toBe("lark");
  expect(domainOfGrant(saved)).toBe("lark");
});

it("an account nobody signs in to stays the only one of its service", async () => {
  const address = "rome@example.com";
  const { registry } = await boot(
    { profile: { address } },
    "authorized",
    makeEmailDescriptor(stub),
  );
  expect(registry.get("mail")?.noSignIn).toBe(true);
  expect(await registry.admitSetup({ connectionKind: "email" })).toMatchObject({ why: "held" });
  close();
  expect((await boot({ profile })).connection?.noSignIn).toBeUndefined();
});
