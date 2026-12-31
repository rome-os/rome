// Provider OAuth bundle → grant ledger imports (github/google): the credential mapper and the shared connection import.
//
// Covers:
//   credentialFromBundle:
//     github/google — flat { accessToken, refreshToken?, expiresAt? }; expiry
//       maps to a Date (google's tokens DO expire) or "never"; null on no token
//   importProviderBundle: mints a connection + imports on first call, reuses on
//     re-import (idempotent no-op), no-ops when the service isn't registered
//     or the bundle carries no token

import { oauthTestService } from "./oauth/test-service.js";
import { afterEach, describe, expect, it, rs } from "@rstest/core";

import { createTestDb } from "../test/db.js";
import type { DrizzleDb } from "../db/index.js";
import type { OAuthProvider } from "./oauth/oauth-providers.js";
import type { OAuthTokenBundle } from "./oauth/oauth-token-bundle.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { ConnectionRegistry } from "./registry.js";
import {
  accessFromBundle,
  credentialFromBundle,
  importProviderBundle,
} from "./providers-import.js";
import { heldAccount } from "./test-fixtures.js";
import { oauthKindOf } from "./oauth/service.js";

// A fresh drizzle-backed connections repository per test;
// the ledger shares each test's db (distinct tables), closed after each test.
const openDbs: Array<() => void> = [];
afterEach(() => {
  while (openDbs.length) openDbs.pop()?.();
});
function freshDb(): DrizzleDb {
  const { db, close } = createTestDb();
  openDbs.push(close);
  return db;
}

/** A registry declaring every provider in `providers` over the test db's ledger. */
function makeRegistry(
  db: DrizzleDb,
  providers: OAuthProvider[] = ["github", "google"],
): ConnectionRegistry {
  const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
  for (const provider of providers)
    registry.register(oauthTestService(provider), { savedAs: provider });
  return registry;
}

describe("credentialFromBundle", () => {
  it("github: flattens accessToken into a non-expiring credential when no expiry", () => {
    const cred = credentialFromBundle({ accessToken: "gho_x" });
    expect(cred).toEqual({ material: { accessToken: "gho_x" }, expiresAt: "never" });
  });

  it("google: carries refreshToken + expiresAt, and maps the expiry to a Date", () => {
    const cred = credentialFromBundle({
      accessToken: "ya29.x",
      refreshToken: "1//r",
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
    expect(cred?.material).toEqual({
      accessToken: "ya29.x",
      refreshToken: "1//r",
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
    expect(cred?.expiresAt).toBeInstanceOf(Date);
    expect((cred?.expiresAt as Date).toISOString()).toBe("2030-01-01T00:00:00.000Z");
  });

  it("returns null when the bundle carries no usable token", () => {
    expect(credentialFromBundle({})).toBeNull();
    expect(credentialFromBundle({ accessToken: "   " })).toBeNull();
    expect(credentialFromBundle({ accessToken: null })).toBeNull();
  });
});

describe("the account a sign-in reaches", () => {
  const PERSON = {
    subject: "42",
    login: "octocat",
    displayName: "Octo Cat",
    email: "o@example.com",
    avatarUrl: "https://a/o.png",
  };
  const { subject: id, login: handle, ...shown } = PERSON;
  const signIn = (
    provider: OAuthProvider,
    person: Record<string, unknown>,
    bundle: OAuthTokenBundle = {},
  ) => accessFromBundle(provider, { accessToken: "t", ...bundle }, person, async () => []);

  it.each([
    ["github", PERSON, { id, name: "octocat", handle, ...shown }],
    // Google and Microsoft give no handle.
    ["google", { subject: "s", email: "u@g.com" }, { id: "s", name: "u@g.com", email: "u@g.com" }],
    ["google", { subject: "s", displayName: "Ada" }, { id: "s", name: "Ada", displayName: "Ada" }],
    ["google", { subject: "s" }, { id: "s", name: "Gmail" }],
    // Notion gives an email only to an integration that may read it.
    [
      "notion",
      { subject: "bot", login: "Acme", displayName: "Ada" },
      { id: "bot", name: "Acme (Ada)", handle: "Acme", displayName: "Ada" },
    ],
    ["notion", { subject: "bot", login: "Acme" }, { id: "bot", name: "Acme", handle: "Acme" }],
  ] as const)("%s: %j", async (provider, person, account) => {
    expect((await signIn(provider, person))?.account).toEqual(account);
  });

  it("is a Shopify store by its domain", async () => {
    const domain = "acme.myshopify.com";
    const { account } = (await signIn("shopify", {
      subject: domain,
      login: domain,
      displayName: "Acme Goods",
      avatarUrl: null,
    }))!;
    expect(account).toEqual({
      id: domain,
      name: domain,
      handle: domain,
      displayName: "Acme Goods",
    });
    for (const person of [{ displayName: "Acme" }, { login: "acme.example.com" }])
      await expect(signIn("shopify", person)).rejects.toThrow(/myshopify\.com/);
  });

  it("fails when the provider does not say whose it is, or says it in another form", async () => {
    await expect(signIn("github", { login: "", email: null })).rejects.toThrow(
      "Rome could not tell which GitHub account signed in",
    );
    await expect(signIn("github", { subject: "42", login: 42 })).rejects.toThrow();
  });

  it("is none without a token", async () => {
    expect(await signIn("github", PERSON, { accessToken: " " })).toBeNull();
  });
});

describe("a malformed grant fails loudly and stores nothing", () => {
  it("importProviderBundle rejects and leaves no connection behind", async () => {
    const registry = makeRegistry(freshDb());
    await expect(
      importProviderBundle(registry, "github", { accessToken: "gho" }, { login: 42 }),
    ).rejects.toThrow();
    expect(registry.find("github")).toEqual([]);
  });
});

async function grantProfile(registry: ConnectionRegistry, provider: OAuthProvider) {
  const conn = registry.find(provider)[0];
  const [held] = await registry.heldOf(provider);
  return { ...(await registry.grantOf(conn.id)), credential: held?.credential };
}

describe("importProviderBundle records the account", () => {
  it("writes the account on the grant in the same import as the credential", async () => {
    const registry = makeRegistry(freshDb());
    await importProviderBundle(
      registry,
      "github",
      { accessToken: "gho_a", scope: ["repo"] },
      { subject: "1", login: "ada", email: "ada@example.com" },
    );
    const rec = await grantProfile(registry, "github");
    expect(rec?.state).toBe("authorized");
    expect(rec?.account).toEqual({ id: "1", name: "ada", handle: "ada", email: "ada@example.com" });
    expect(rec?.credential?.scopes).toEqual(["repo"]);
  });

  it("fix replaces both the account and the credential", async () => {
    const registry = makeRegistry(freshDb());
    await importProviderBundle(
      registry,
      "github",
      { accessToken: "gho_1", scope: ["repo"] },
      { subject: "42", login: "old" },
    );
    await importProviderBundle(
      registry,
      "github",
      { accessToken: "gho_2", scope: ["repo", "gist"] },
      { subject: "42", login: "new", email: "new@example.com" },
    );
    const rec = await grantProfile(registry, "github");
    expect(rec?.account).toEqual({
      id: "42",
      name: "new",
      handle: "new",
      email: "new@example.com",
    });
    expect(rec?.credential).toMatchObject({
      material: { accessToken: "gho_2" },
      scopes: ["repo", "gist"],
    });
  });

  it("refreshes the account on fix even when the token is byte-identical", async () => {
    const registry = makeRegistry(freshDb());
    // Same access token both times, but the identity changed (renamed login,
    // broader scopes) — the account must still land, or the grant keeps a stale one.
    await importProviderBundle(
      registry,
      "github",
      { accessToken: "gho_same", scope: ["repo"] },
      { subject: "42", login: "before" },
    );
    await importProviderBundle(
      registry,
      "github",
      { accessToken: "gho_same", scope: ["repo", "gist"] },
      { subject: "42", login: "after", email: "after@example.com" },
    );
    const rec = await grantProfile(registry, "github");
    expect(rec?.account).toEqual({
      id: "42",
      name: "after",
      handle: "after",
      email: "after@example.com",
    });
    expect(rec?.credential?.scopes).toEqual(["repo", "gist"]);
  });

  it("keeps the account of the grant that degraded — no wipe on degrade", async () => {
    const db = freshDb();
    const registry = makeRegistry(db);
    // A google token that has already expired, granted with an identity.
    await importProviderBundle(
      registry,
      "google",
      {
        accessToken: "ya29.stale",
        scope: ["email"],
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      },
      { subject: "s", displayName: "u", email: "u@g.com" },
    );
    // Boot: load() keeps it; the renewal pass renews once (renewThroughRomeCloud
    // is refused) → the grant degrades.
    const registry2 = makeRegistry(db);
    await registry2.load();
    await registry2.renewExpiring(60_000);
    expect(registry2.find("google")[0].grantState()).toBe("degraded");
    // The degrade wrote state + reason only — the account is untouched.
    const rec = await grantProfile(registry2, "google");
    expect(rec?.account).toEqual({ id: "s", name: "u@g.com", displayName: "u", email: "u@g.com" });
    expect(rec?.credential?.scopes).toEqual(["email"]);
  });
});

describe("which Notion account signed in", () => {
  const PERSON = { email: "yu@acme.com", displayName: "Yu" };
  /** What Rome Cloud hands over once `user` lets Rome into `workspace`, as the bot `bot`. */
  const answer = (workspace: string, user: string, bot: string) => ({
    accessToken: `token-${bot}`,
    raw: { bot_id: bot, workspace_id: workspace, owner: { type: "user", user: { id: user } } },
  });
  const before = (bot: string, login: string) => ({
    bundle: { accessToken: `token-${bot}` },
    account: { subject: bot, login, ...PERSON },
  });
  const reach = async (registry: ConnectionRegistry) =>
    Promise.all(
      registry.find("notion").map(async ({ id }) => (await registry.grantOf(id))?.reaches),
    );

  it("is the same one when the workspace is connected again as another bot", async () => {
    const registry = makeRegistry(freshDb(), ["notion"]);
    for (const [bot, login] of [
      ["bot-1", "Acme"],
      ["bot-2", "Acme Inc"],
    ])
      await importProviderBundle(registry, "notion", answer("w-1", "u-1", bot), {
        subject: bot,
        login,
        ...PERSON,
      });
    expect(await reach(registry)).toEqual([{ platform: "notion", accountId: "w-1:u-1" }]);
  });

  it.each([
    ["the bot", "bot-1", "Acme Inc"],
    ["the name", "bot-2", "Acme"],
  ])("knows a connection from before the lasting id by %s, and from then on by that id", async (_by, bot, login) => {
    const registry = makeRegistry(freshDb(), ["notion"]);
    const old = before("bot-1", "Acme");
    await importProviderBundle(registry, "notion", old.bundle, old.account);
    expect(await reach(registry)).toEqual([{ platform: "notion", accountId: "bot-1" }]);

    await importProviderBundle(registry, "notion", answer("w-1", "u-1", bot), {
      subject: bot,
      login,
      ...PERSON,
    });
    await importProviderBundle(registry, "notion", answer("w-1", "u-1", "bot-3"), {
      subject: "bot-3",
      login: "Acme Ltd",
      ...PERSON,
    });
    expect(await reach(registry)).toEqual([{ platform: "notion", accountId: "bot-1" }]);
  });

  it.each([
    ["the lasting id", "w-2:u-1", { lasting: "w-2:u-1" }],
    ["the bot", "bot-2", {}],
  ])("knows an account by %s before one that only has the same name", async (_by, id, material) => {
    const name = "Acme (yu@acme.com)";
    const held = async () => [
      heldAccount(
        { material: {}, expiresAt: "never" },
        { connection: "first", account: { id: "bot-1", name } },
      ),
      heldAccount(
        { material, expiresAt: "never" },
        { connection: "second", account: { id, name } },
      ),
    ];
    const person = { subject: "bot-2", login: "Acme", ...PERSON };
    const access = await accessFromBundle("notion", answer("w-2", "u-1", "bot-2"), person, held);
    expect(access?.account.id).toBe(id);
  });

  it.each([
    ["the workspace has no name", undefined, { subject: "bot-2" }, "yu@acme.com"],
    ["Notion gives no id", "Acme", {}, "Acme (yu@acme.com)"],
  ])("does not know an account by its name when %s", async (_case, login, ids, name) => {
    const held = async () => [
      heldAccount(
        { material: {}, expiresAt: "never" },
        { connection: "first", account: { id: "bot-1", name } },
      ),
    ];
    const person = { ...ids, login, ...PERSON };
    const access = accessFromBundle("notion", { accessToken: "t" }, person, held);
    await (login
      ? expect(access).rejects.toThrow(/could not tell which Notion account/)
      : expect(access).resolves.toMatchObject({ account: { id: "bot-2" } }));
  });

  it("adds another workspace beside the first, also one of the same name", async () => {
    const registry = makeRegistry(freshDb(), ["notion"]);
    const signIn = (workspace: string, bot: string) =>
      importProviderBundle(registry, "notion", answer(workspace, "u-1", bot), {
        subject: bot,
        login: "Acme",
        ...PERSON,
      });
    await signIn("w-1", "bot-1");
    await signIn("w-2", "bot-2");
    // Each is known again as itself.
    await signIn("w-1", "bot-3");
    expect(await reach(registry)).toEqual([
      { platform: "notion", accountId: "w-1:u-1" },
      { platform: "notion", accountId: "w-2:u-1" },
    ]);
  });
});

const BUNDLES: Array<[OAuthProvider, OAuthTokenBundle]> = [
  ["github", { accessToken: "gho_a" }],
  ["google", { accessToken: "ya29.a", refreshToken: "1//r" }],
];

describe.each(BUNDLES)("importProviderBundle [%s]", (provider, bundle) => {
  it("mints a connection and imports the grant on first call", async () => {
    const registry = makeRegistry(freshDb());
    expect(registry.find(provider)).toHaveLength(0);

    const imported = await importProviderBundle(registry, provider, bundle, { subject: "42" });
    expect(imported).toBe(true);

    const conn = registry.find(provider)[0];
    expect(conn).toBeDefined();
    expect(conn.grantState()).toBe("authorized");
  });

  it("reuses the existing connection on re-import (idempotent — no duplicate)", async () => {
    const registry = makeRegistry(freshDb());
    await importProviderBundle(registry, provider, bundle, { subject: "42" });
    await importProviderBundle(registry, provider, bundle, { subject: "42" });
    expect(registry.find(provider)).toHaveLength(1);
    expect(registry.find(provider)[0].grantState()).toBe("authorized");
  });

  it("no-ops when the bundle carries no token", async () => {
    const registry = makeRegistry(freshDb());
    const imported = await importProviderBundle(registry, provider, {}, { subject: "42" });
    expect(imported).toBe(false);
    expect(registry.find(provider)).toHaveLength(0);
  });

  it("no-ops when the provider's service isn't registered", async () => {
    const registry = makeRegistry(freshDb(), []);
    const imported = await importProviderBundle(registry, provider, bundle, { subject: "42" });
    expect(imported).toBe(false);
  });
});

describe("Shopify holds several stores", () => {
  const store = (name: string, accessToken: string) =>
    [
      { accessToken, refreshToken: `refresh-${accessToken}` },
      { login: `${name}.myshopify.com`, displayName: name },
    ] as const;

  it("adds a second store, and reconnecting one leaves the other as it was", async () => {
    const registry = makeRegistry(freshDb(), ["shopify"]);
    await importProviderBundle(registry, "shopify", ...store("acme", "a-1"));
    await importProviderBundle(registry, "shopify", ...store("globex", "g-1"));
    const [acme, globex] = registry.find("shopify");
    if (!acme || !globex) throw new Error("expected two stores");
    const before = [await registry.grantOf(acme.id), (await registry.heldOf("shopify"))[0]];

    await importProviderBundle(registry, "shopify", ...store("globex", "g-2"));

    expect(registry.find("shopify")).toHaveLength(2);
    const [first, second] = await registry.heldOf("shopify");
    expect([await registry.grantOf(acme.id), first]).toEqual(before);
    expect(await registry.grantOf(globex.id)).toMatchObject({
      reaches: { accountId: "globex.myshopify.com" },
    });
    expect(second?.credential.material).toMatchObject({ accessToken: "g-2" });
  });
});

describe("a sign-in fix that reaches another account", () => {
  it("connects the other account beside the first, which stays as it was", async () => {
    const registry = makeRegistry(freshDb());
    await importProviderBundle(registry, "github", { accessToken: "gho-1" }, { subject: "42" });
    const [first] = registry.find("github");

    await importProviderBundle(registry, "github", { accessToken: "gho-2" }, { subject: "99" });

    expect(registry.find("github")).toHaveLength(2);
    expect(registry.find("github")[0]?.id).toBe(first!.id);
    const rec = await grantProfile(registry, "github");
    expect(rec?.account).toMatchObject({ id: "42" });
  });

  it("leaves the connection alone when a sign-in to Rome reaches another account", async () => {
    const registry = makeRegistry(freshDb());
    await importProviderBundle(registry, "github", { accessToken: "gho-1" }, { subject: "42" });
    const [first] = registry.find("github");

    await expect(
      importProviderBundle(
        registry,
        "github",
        { accessToken: "gho-2" },
        { subject: "99" },
        { signIn: true },
      ),
    ).resolves.toBe(true);

    expect(registry.find("github").map((connection) => connection.id)).toEqual([first!.id]);
    const rec = await grantProfile(registry, "github");
    expect(rec?.account).toMatchObject({ id: "42" });
    expect(rec?.credential?.material).toMatchObject({ accessToken: "gho-1" });
  });

  it("lets a sign-in to Rome through that does not say whose account it is", async () => {
    const registry = makeRegistry(freshDb());
    const signIn = () =>
      importProviderBundle(registry, "github", { accessToken: "gho" }, {}, { signIn: true });
    await expect(signIn()).resolves.toBe(true);
    expect(registry.find("github")).toEqual([]);
  });

  it("lets a sign-in to Rome with the same account renew the grant", async () => {
    const registry = makeRegistry(freshDb());
    await importProviderBundle(registry, "github", { accessToken: "gho-1" }, { subject: "42" });
    const [first] = registry.find("github");

    await importProviderBundle(
      registry,
      "github",
      { accessToken: "gho-2" },
      { subject: "42" },
      { signIn: true },
    );

    expect(registry.find("github").map((connection) => connection.id)).toEqual([first!.id]);
  });
});

describe("a redeem racing a disconnect", () => {
  it("lets a sign-in through while the disconnect runs, granting nothing", async () => {
    const registry = makeRegistry(freshDb());
    await importProviderBundle(registry, "github", { accessToken: "gho-1" }, { subject: "42" });
    const [old] = registry.find("github");

    const disconnect = registry.disconnect(old!.id);
    const signIn = importProviderBundle(
      registry,
      "github",
      { accessToken: "gho-2" },
      { subject: "42" },
      { signIn: true },
    );
    await expect(signIn).resolves.toBe(true);
    await disconnect;
    expect(registry.find("github")).toHaveLength(0);
  });

  it("is refused while the disconnect runs, and never lands on the connection being removed", async () => {
    const registry = makeRegistry(freshDb());
    await importProviderBundle(registry, "github", { accessToken: "gho-1" }, { subject: "42" });
    const [old] = registry.find("github");

    const disconnect = registry.disconnect(old!.id);
    const redeem = importProviderBundle(
      registry,
      "github",
      { accessToken: "gho-2" },
      { subject: "42" },
    );
    await expect(redeem).rejects.toThrow("is being disconnected");
    await disconnect;

    expect(registry.find("github")).toHaveLength(0);
    // Once it is deleted, the redeem connects afresh.
    await importProviderBundle(registry, "github", { accessToken: "gho-2" }, { subject: "42" });
    const connections = registry.find("github");
    expect(connections).toHaveLength(1);
    expect(connections[0]!.id).not.toBe(old!.id);
  });
});
