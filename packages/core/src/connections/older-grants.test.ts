import type { Service } from "./service.js";
import { afterEach, expect, it } from "@rstest/core";
import { createTestDb } from "../test/db.js";
import { discordAppService } from "./kinds/discord-app/service.js";
import { discordService } from "./kinds/discord/service.js";
import { emailService } from "./kinds/email/service.js";
import { domainOfGrant } from "./platform.js";
import { feishuService } from "./kinds/feishu/service.js";
import { lineService } from "./kinds/line/service.js";
import { linkedinService } from "./kinds/linkedin/service.js";
import { slackAppService } from "./kinds/slack-app/service.js";
import { telegramService } from "./kinds/telegram/service.js";
import { telegramUserService } from "./kinds/telegram-user/service.js";
import { whatsappService } from "./kinds/whatsapp/service.js";
import type { Account } from "./types.js";
import type { PersistedCredential } from "./grant.js";
import { lacksPermission } from "./held-connections.js";
import { oauthTestService } from "./oauth/test-service.js";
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
const OLDER: [string, Service, Record<string, unknown>, Account][] = [
  [
    "github",
    oauthTestService("github"),
    { subject: "42", login: "yu", ...person },
    { id: "42", name: "yu", handle: "yu", ...person },
  ],
  [
    "github_app",
    oauthTestService("github_app"),
    { subject: "42", login: "yu" },
    { id: "42", name: "yu", handle: "yu" },
  ],
  [
    "google",
    oauthTestService("google"),
    { subject: "s", ...person },
    { id: "s", name: "yu@acme.com", ...person },
  ],
  [
    "microsoft",
    oauthTestService("microsoft"),
    { subject: "s", email: "yu@acme.com" },
    { id: "s", name: "yu@acme.com", email: "yu@acme.com" },
  ],
  [
    "shopify",
    oauthTestService("shopify"),
    { login: "acme.myshopify.com", displayName: "Acme" },
    {
      id: "acme.myshopify.com",
      name: "acme.myshopify.com",
      handle: "acme.myshopify.com",
      displayName: "Acme",
    },
  ],
  [
    "notion",
    oauthTestService("notion"),
    { subject: "bot", workspaceId: "w", userId: "u", login: "Acme", ...person },
    { id: "w:u", name: "Acme (yu@acme.com)", handle: "Acme", ...person },
  ],
  [
    "notion",
    oauthTestService("notion"),
    { subject: "bot", login: "Acme", displayName: "Yu" },
    { id: "bot", name: "Acme (Yu)", handle: "Acme", displayName: "Yu" },
  ],
  [
    "slack_app",
    slackAppService(stub),
    { teamId: "T1", botUserId: "U1", workspaceName: "Acme" },
    { id: "T1/U1", name: "Acme (T1)", displayName: "Rome (Acme)" },
  ],
  [
    "discord_app",
    discordAppService(stub),
    { botId: "9", botUsername: "Rome" },
    { id: "9", name: "Rome", displayName: "Rome" },
  ],
  [
    "discord",
    discordService(stub),
    { botId: "9", botUsername: "rome" },
    { id: "9", name: "rome", handle: "rome" },
  ],
  [
    "telegram",
    telegramService(),
    { botId: "42", botUsername: "@rome_bot" },
    { id: "42", name: "@rome_bot", handle: "@rome_bot" },
  ],
  [
    "telegram_user",
    telegramUserService(),
    { userId: "7", username: "@yu", displayName: "Yu", phoneNumber: "+1555", connectedAt: at },
    { id: "7", name: "@yu", handle: "@yu", displayName: "Yu" },
  ],
  [
    "telegram_user",
    telegramUserService(),
    { userId: "7", displayName: "Yu" },
    { id: "7", name: "Yu", displayName: "Yu" },
  ],
  [
    "feishu",
    feishuService(stub),
    { appId: "cli_a", domain: "lark", botName: "Rome" },
    { id: "cli_a", name: "Rome (cli_a)", handle: "cli_a", displayName: "Rome" },
  ],
  [
    "line",
    lineService(stub),
    { botUserId: "U2", basicId: "@rome", displayName: "Rome" },
    { id: "U2", name: "@rome", handle: "@rome", displayName: "Rome" },
  ],
  [
    "linkedin",
    linkedinService(stub),
    { plainId: "11", publicId: "yu-z", displayName: "Yu", connectedAt: at },
    { id: "11", name: "yu-z", handle: "yu-z", displayName: "Yu" },
  ],
  [
    "whatsapp",
    whatsappService(stub),
    { jid: "1555@s.whatsapp.net", phoneNumber: "1555" },
    { id: "1555@s.whatsapp.net", name: "+1555", handle: "+1555" },
  ],
  [
    "email",
    emailService(stub),
    { address: "me@romeos.cc" },
    { id: "me@romeos.cc", name: "me@romeos.cc", handle: "me@romeos.cc", email: "me@romeos.cc" },
  ],
];

it.each(
  OLDER.map(([kind, service, stored, account]) => [kind, { service, stored, account }] as const),
)("a %s account is the same one after the upgrade, also where its record has a field unknown now", async (kind, {
  service,
  stored,
  account,
}) => {
  const { store, registry, saved } = await boot({ profile: stored }, "authorized", kind, service);
  expect(saved.account).toEqual(account);
  await convertOlderGrants(store, registry);
  expect(await store.grantOf("mail")).toEqual(saved);
  close();
  const odd = await boot({ profile: { ...stored, unknown: 1 } }, "authorized", kind, service);
  expect(odd.saved.account).toEqual(account);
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

/** A Rome that boots on a grant an earlier version saved. */
async function boot(
  grant: { profile: Record<string, unknown>; scopes?: string[] },
  state: "authorized" | "degraded" = "authorized",
  kind = "google",
  service = oauthTestService("google"),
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
    connectionKind: kind,
    label: "Gmail",
    createdAt: new Date(0),
    grant: { state, credential, profile: grant.profile },
  });
  const registry = new ConnectionRegistry({ repository: store });
  registry.register(service, { savedAs: kind });
  await convertOlderGrants(store, registry);
  await registry.load({ deferCapabilities: true });
  return {
    store,
    registry,
    connection: registry.get("mail"),
    saved: (await store.grantOf("mail"))!,
    lacks: lacksPermission(registry.get("mail")),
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
  const { saved } = await boot({ profile: lark }, "authorized", "feishu", feishuService(stub));
  expect(saved.credential?.material.record.domain).toBe("lark");
  expect(domainOfGrant(saved)).toBe("lark");
});

it("an account nobody signs in to stays the only one of its service", async () => {
  const address = "rome@example.com";
  const { registry } = await boot(
    { profile: { address } },
    "authorized",
    "email",
    emailService(stub),
  );
  expect(registry.get("mail")?.noSignIn).toBe(true);
  expect(await registry.admitSetup({ connectionKind: "email" })).toMatchObject({ why: "held" });
  close();
  // An added service that has no sign-in said so in the profile.
  expect((await boot({ profile: { ...profile, open: true } })).connection.noSignIn).toBe(true);
  close();
  expect((await boot({ profile })).connection.noSignIn).toBeUndefined();
});
