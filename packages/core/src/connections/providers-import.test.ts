// Provider OAuth bundle → grant ledger imports (github/google): the credential mapper and the shared connection import.
//
// Covers:
//   credentialFromBundle:
//     github/google — flat { accessToken, refreshToken?, expiresAt? }; expiry
//       maps to a Date (google's tokens DO expire) or "never"; null on no token
//   importProviderBundle: mints a connection + imports on first call, reuses on
//     re-import (idempotent no-op), no-ops when the descriptor isn't registered
//     or the bundle carries no token

import { oauthDescriptor } from "./oauth/test-descriptor.js";
import { afterEach, describe, expect, it, rs } from "@rstest/core";

// The real OAuth descriptor's custody hook (added/5c) writes the tmpfs
// token file + spawns `gh` off every authorized/revoke transition. These tests
// exercise the ledger-import logic, not custody, so stub both custody libs to
// keep them off the real disk / `gh` binary (which would clobber a developer's
// real gh auth on revoke). Custody firing itself is covered in
// registry-lifecycle.test.ts.
rs.mock("./oauth/github-shell-integration.js", () => ({
  syncGithubShellIntegrationForProvider: rs.fn(async () => {}),
  clearGithubShellIntegrationForProvider: rs.fn(async () => {}),
}));
rs.mock("./oauth/provider-token-files.js", () => ({
  syncOtherGithubTokenFiles: rs.fn(async () => {}),
  githubTokenUsage: rs.fn(() => []),
  syncProviderTokenFile: rs.fn(async () => {}),
  clearProviderTokenFile: rs.fn(async () => {}),
}));

import { createTestDb } from "../test/db.js";
import type { DrizzleDb } from "../db/index.js";
import type { OAuthProvider } from "./oauth/oauth-providers.js";
import type { OAuthTokenBundle } from "./oauth/oauth-token-bundle.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { ConnectionRegistry } from "./registry.js";
import {
  credentialFromBundle,
  grantProfileFromBundle,
  importProviderBundle,
} from "./providers-import.js";
import { oauthKindOf } from "./oauth/descriptor.js";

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
  for (const provider of providers) registry.register(oauthDescriptor(provider));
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

describe("grantProfileFromBundle", () => {
  it("github: identity fields + scopes", () => {
    const profile = grantProfileFromBundle(
      "github",
      { accessToken: "gho", scope: ["repo", "read:user"] },
      {
        subject: "42",
        login: "octocat",
        displayName: "Octo Cat",
        email: "o@example.com",
        avatarUrl: "https://a/o.png",
      },
    );
    expect(profile).toEqual({
      subject: "42",
      login: "octocat",
      displayName: "Octo Cat",
      email: "o@example.com",
      avatarUrl: "https://a/o.png",
      scopes: ["repo", "read:user"],
    });
  });

  it("shopify: the store's identity lands on the profile; the refresh token stays material", () => {
    const bundle: OAuthTokenBundle = {
      accessToken: "shpat_live",
      refreshToken: "shprt_live",
      expiresAt: "2026-10-21T04:00:00.000Z",
      scope: ["read_products"],
      raw: { shop: "acme.myshopify.com" },
    };
    const profile = grantProfileFromBundle("shopify", bundle, {
      subject: "acme.myshopify.com",
      login: "acme.myshopify.com",
      displayName: "Acme Goods",
      email: "owner@example.com",
      avatarUrl: null,
    });
    expect(profile).toEqual({
      subject: "acme.myshopify.com",
      login: "acme.myshopify.com",
      displayName: "Acme Goods",
      email: "owner@example.com",
      scopes: ["read_products"],
    });
    expect(credentialFromBundle(bundle)).toEqual({
      material: {
        accessToken: "shpat_live",
        refreshToken: "shprt_live",
        expiresAt: "2026-10-21T04:00:00.000Z",
      },
      expiresAt: new Date("2026-10-21T04:00:00.000Z"),
    });
  });

  it("shopify: fails the grant when Rome Cloud doesn't name the store's domain", () => {
    const bundle: OAuthTokenBundle = { accessToken: "shpat_live", raw: {} };
    expect(() => grantProfileFromBundle("shopify", bundle, { displayName: "Acme" })).toThrow(
      /myshopify\.com/,
    );
    expect(() => grantProfileFromBundle("shopify", bundle, { login: "acme.example.com" })).toThrow(
      /myshopify\.com/,
    );
  });

  it("omits empty identity fields and empty scopes — sparse but typed", () => {
    expect(grantProfileFromBundle("github", { accessToken: "gho" }, {})).toEqual({});
    expect(
      grantProfileFromBundle("github", { accessToken: "gho" }, { login: "", email: null }),
    ).toEqual({});
  });

  it("carries only the OAuth profile keys — no handoff metadata bag reaches the ledger", () => {
    const profile = grantProfileFromBundle(
      "google",
      { accessToken: "ya29", scope: ["email"] },
      { email: "u@g.com" },
    );
    expect(Object.keys(profile).sort()).toEqual(["email", "scopes"]);
  });

  it("rejects a raw payload whose values fail the service schema — nothing is coerced", () => {
    expect(() => grantProfileFromBundle("github", { accessToken: "gho" }, { login: 42 })).toThrow();
    expect(() =>
      grantProfileFromBundle("google", { accessToken: "ya29" }, { displayName: ["a"] }),
    ).toThrow();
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
  const rec = await registry.grantOf(conn.id);
  return rec;
}

describe("importProviderBundle records the grant profile", () => {
  it("writes the typed profile on the grant in the same import as the credential", async () => {
    const registry = makeRegistry(freshDb());
    await importProviderBundle(
      registry,
      "github",
      { accessToken: "gho_a", scope: ["repo"] },
      { login: "ada", email: "ada@example.com" },
    );
    const rec = await grantProfile(registry, "github");
    expect(rec?.state).toBe("authorized");
    expect(rec?.profile).toEqual({
      login: "ada",
      email: "ada@example.com",
      scopes: ["repo"],
    });
  });

  it("records no profile on the boot path (no account supplied)", async () => {
    const registry = makeRegistry(freshDb());
    await importProviderBundle(registry, "github", { accessToken: "gho" });
    const rec = await grantProfile(registry, "github");
    expect(rec?.state).toBe("authorized");
    expect(rec?.profile).toBeUndefined();
  });

  it("fix replaces both the profile and the credential", async () => {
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
    expect(rec?.profile).toEqual({
      subject: "42",
      login: "new",
      email: "new@example.com",
      scopes: ["repo", "gist"],
    });
    expect(rec?.credential?.material).toEqual({ kind: "inline", record: { accessToken: "gho_2" } });
  });

  it("refreshes the profile on fix even when the token is byte-identical", async () => {
    const registry = makeRegistry(freshDb());
    // Same access token both times, but the identity changed (renamed login,
    // broader scopes) — the profile must still land, or the grant keeps a stale one.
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
    expect(rec?.profile).toEqual({
      subject: "42",
      login: "after",
      email: "after@example.com",
      scopes: ["repo", "gist"],
    });
  });

  it("keeps the profile of the grant that degraded — no wipe on degrade", async () => {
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
      { displayName: "u", email: "u@g.com" },
    );
    // Boot: load() keeps it; the renewal pass renews once (romeCloudOAuth
    // is refused) → the grant degrades.
    const registry2 = makeRegistry(db);
    await registry2.load();
    await registry2.renewExpiring(60_000);
    expect(registry2.find("google")[0].auth.grants().user).toBe("degraded");
    // The degrade wrote state + reason only — the profile is untouched.
    const rec = await grantProfile(registry2, "google");
    expect(rec?.profile).toEqual({ displayName: "u", email: "u@g.com", scopes: ["email"] });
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
      registry.find("notion").map(async ({ id }) => (await registry.grantOf(id))?.account),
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
  ])("knows a connection from before the lasting id by %s, and gives it that id", async (_by, bot, login) => {
    const registry = makeRegistry(freshDb(), ["notion"]);
    const old = before("bot-1", "Acme");
    await importProviderBundle(registry, "notion", old.bundle, old.account);
    expect(await reach(registry)).toEqual([{ platform: "notion", accountId: "bot-1" }]);

    await importProviderBundle(registry, "notion", answer("w-1", "u-1", bot), {
      subject: bot,
      login,
      ...PERSON,
    });
    expect(await reach(registry)).toEqual([{ platform: "notion", accountId: "w-1:u-1" }]);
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

const BUNDLES: Array<[OAuthProvider, string, OAuthTokenBundle]> = [
  ["github", "user", { accessToken: "gho_a" }],
  ["google", "user", { accessToken: "ya29.a", refreshToken: "1//r" }],
];

describe.each(BUNDLES)("importProviderBundle [%s]", (provider, grant, bundle) => {
  it("mints a connection and imports the grant on first call", async () => {
    const registry = makeRegistry(freshDb());
    expect(registry.find(provider)).toHaveLength(0);

    const imported = await importProviderBundle(registry, provider, bundle);
    expect(imported).toBe(true);

    const conn = registry.find(provider)[0];
    expect(conn).toBeDefined();
    expect(conn.auth.grants()[grant]).toBe("authorized");
  });

  it("reuses the existing connection on re-import (idempotent — no duplicate)", async () => {
    const registry = makeRegistry(freshDb());
    await importProviderBundle(registry, provider, bundle, { subject: "42" });
    await importProviderBundle(registry, provider, bundle, { subject: "42" });
    expect(registry.find(provider)).toHaveLength(1);
    expect(registry.find(provider)[0].auth.grants()[grant]).toBe("authorized");
  });

  it("no-ops when the bundle carries no token", async () => {
    const registry = makeRegistry(freshDb());
    const imported = await importProviderBundle(registry, provider, {});
    expect(imported).toBe(false);
    expect(registry.find(provider)).toHaveLength(0);
  });

  it("no-ops when the provider's descriptor isn't registered", async () => {
    const registry = makeRegistry(freshDb(), []);
    const imported = await importProviderBundle(registry, provider, bundle);
    expect(imported).toBe(false);
  });
});

describe("Shopify stores", () => {
  const store = (name: string, accessToken: string) =>
    [
      { accessToken, refreshToken: `refresh-${accessToken}` },
      { login: `${name}.myshopify.com`, displayName: name },
    ] as const;

  it("refuses a second store, and leaves the first as it was", async () => {
    const registry = makeRegistry(freshDb(), ["shopify"]);
    await importProviderBundle(registry, "shopify", ...store("acme", "a-1"));
    const [acme] = registry.find("shopify");
    if (!acme) throw new Error("expected a store");
    const before = await registry.grantOf(acme.id);
    await expect(
      importProviderBundle(registry, "shopify", ...store("globex", "g-1")),
    ).rejects.toThrow("connected to another account");
    expect(await registry.grantOf(acme.id)).toEqual(before);
  });

  it("are told apart once a kind may hold several", async () => {
    const registry = makeRegistry(freshDb(), []);
    registry.register({ ...oauthDescriptor("shopify"), severalAccounts: true });
    await importProviderBundle(registry, "shopify", ...store("acme", "a-1"));
    await importProviderBundle(registry, "shopify", ...store("globex", "g-1"));
    const [acme, globex] = registry.find("shopify");
    if (!acme || !globex) throw new Error("expected two stores");
    const before = await registry.grantOf(acme.id);

    await importProviderBundle(registry, "shopify", ...store("globex", "g-2"));

    expect(registry.find("shopify")).toHaveLength(2);
    expect(await registry.grantOf(acme.id)).toEqual(before);
    expect(await registry.grantOf(globex.id)).toMatchObject({
      account: { accountId: "globex.myshopify.com" },
      credential: { material: { record: { accessToken: "g-2" } } },
    });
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
    expect(rec?.profile).toMatchObject({ subject: "42" });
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
    expect(rec?.profile).toMatchObject({ subject: "42" });
    expect(rec?.credential?.material).toMatchObject({ kind: "inline" });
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
