// The /oauth/redeem provider write path (github/google).
//
// The grant ledger is now the SOLE OAuth store. Redeem makes one direct write:
// import the redeemed bundle into the provider's grant (credential + the
// account in one update). The registry tells of the changed credential,
// and github/shell-copies.ts writes the tmpfs token file + gh/git shell auth —
// the route never touches those artifacts. The import is fail-closed: a missing
// registry, or a bundle that yields no usable credential, or a ledger write that
// throws all fail the redeem so nothing reports connected.
//
// This test fakes the redemption + what writes the copies (so nothing hits the
// network, disk, or spawns `gh`) and drives a real ConnectionRegistry, so the
// ledger import AND the copies written off the transition are exercised for real.

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

const {
  redeemRomeCloudOAuthHandoff,
  syncProviderTokenFile,
  syncGithubShellIntegrationForProvider,
  resolveGuardianSession,
} = rs.hoisted(() => ({
  resolveGuardianSession: rs.fn(
    async (..._a: unknown[]): Promise<{ userId: string; via: string } | null> => null,
  ),
  redeemRomeCloudOAuthHandoff: rs.fn(),
  syncProviderTokenFile: rs.fn(async (..._a: unknown[]) => {}),
  syncGithubShellIntegrationForProvider: rs.fn(async (..._a: unknown[]) => {}),
}));

rs.mock("../../connections/oauth/rome-cloud-oauth.js", () => ({
  redeemRomeCloudOAuthHandoff,
  createRomeCloudOAuthStartRedirect: rs.fn(),
  createRomeCloudOAuthStartUrl: rs.fn(() => ""),
  romeCloudUnavailableReason: rs.fn(() => null),
}));
rs.mock("../../connections/oauth/provider-token-files.js", () => ({
  syncOtherGithubTokenFiles: rs.fn(async () => {}),
  githubTokenUsage: rs.fn(() => []),
  syncProviderTokenFile,
  clearProviderTokenFile: rs.fn(async (..._a: unknown[]) => {}),
}));
rs.mock("../../connections/oauth/github-shell-integration.js", () => ({
  syncGithubShellIntegrationForProvider,
  clearGithubShellIntegrationForProvider: rs.fn(async (..._a: unknown[]) => {}),
}));
rs.mock("../../access/guardian-auth-state.js", () => ({
  getGuardianAuthState: rs.fn(async () => ({
    exists: true,
    userId: "guardian-1",
    onboardingComplete: true,
  })),
}));
rs.mock("../../access/auth.js", () => ({
  COOKIE_NAME: "rome_session",
  verifySession: rs.fn(() => null),
  issueGuardianSession: rs.fn(),
}));
rs.mock("../../access/guardian-session.js", () => ({ resolveGuardianSession }));
rs.mock("../../connections/oauth/oauth-providers.js", () => ({
  OAUTH_PROVIDERS: ["google", "github"],
  GITHUB_PROVIDERS: new Set(["github"]),
  getEnabledOAuthProviders: () => ["github"],
  isEnabledOAuthProvider: () => true,
  OAUTH_PROVIDER_INFO: {
    google: { label: "Google", description: "" },
    github: { label: "GitHub", description: "" },
  },
}));

import { createTestDb } from "../../test/db.js";
import { DrizzleConnectionsRepository } from "../../connections/repository-db.js";
import { ConnectionRegistry } from "../../connections/registry.js";
import { keepGithubShellCopies } from "../../connections/github/shell-copies.js";
import { oauthTestService } from "../../connections/oauth/test-service.js";
import type { ApiDeps } from "../deps.js";
import { verifySession } from "../../access/auth.js";
import { oauthRoutes } from "./oauth.js";

// A fresh drizzle-backed connections repository per test;
// opened DBs are closed after each test.
const openDbs: Array<() => void> = [];
function makeLedger(): DrizzleConnectionsRepository {
  const { db, close } = createTestDb();
  openDbs.push(close);
  return new DrizzleConnectionsRepository(db);
}

function makeRegistry(): ConnectionRegistry {
  const repository = makeLedger();
  const registry = new ConnectionRegistry({ repository });
  keepGithubShellCopies(registry, repository);
  for (const provider of ["github", "google"] as const) {
    registry.register(oauthTestService(provider), { savedAs: provider });
  }
  return registry;
}

const logins: string[] = [];

function makeDeps(registry?: ConnectionRegistry): ApiDeps {
  return {
    db: {},
    connectionRegistry: registry,
    loginUsage: { recordLogin: (method: string) => logins.push(method) },
  } as unknown as ApiDeps;
}

async function postRedeem(deps: ApiDeps) {
  const app = new Hono().route("/", oauthRoutes(deps));
  return app.request("/oauth/redeem", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ handoff: "h", state: "s" }),
  });
}

describe("POST /oauth/redeem — ledger-only provider write path", () => {
  beforeEach(() => {
    rs.clearAllMocks();
    logins.length = 0;
  });
  afterEach(() => {
    while (openDbs.length) openDbs.pop()?.();
  });

  it("github: writes the ledger only; grant authorized with its account; the copies follow the transition", async () => {
    redeemRomeCloudOAuthHandoff.mockResolvedValueOnce({
      provider: "github",
      profile: { subject: "7", login: "octocat" },
      tokens: { accessToken: "gho_redeemed", scope: "repo,read:org" },
      metadata: null,
    });
    const registry = makeRegistry();

    const res = await postRedeem(makeDeps(registry));

    expect(res.status).toBe(200);
    // Ledger import happened — a github connection holds an authorized grant that
    // carries the non-secret grant outcome (identity + scopes).
    const conn = registry.find("github")[0];
    expect(conn).toBeDefined();
    expect(conn.grantState()).toBe("authorized");
    const grant = await registry.grantOf(conn.id);
    expect(grant?.account).toEqual({ id: "7", name: "octocat", handle: "octocat" });
    const [held] = await registry.heldOf("github");
    expect(held?.credential.scopes).toEqual(["repo", "read:org"]);
    // The copies were written off the grant transition (not the route), driven by the grant's
    // secret material and account.
    expect(syncProviderTokenFile).toHaveBeenCalledWith("github", { accessToken: "gho_redeemed" });
    expect(syncGithubShellIntegrationForProvider).toHaveBeenCalledWith(
      "github",
      { accessToken: "gho_redeemed" },
      expect.objectContaining({ handle: "octocat" }),
    );
    // Only github was minted.
    expect(registry.find("google")).toHaveLength(0);
    // A redeem with no session yet is a sign-in.
    expect(logins).toEqual(["oauth"]);
  });

  it("google: imports the expiring bundle into the user grant (env gating does not apply)", async () => {
    redeemRomeCloudOAuthHandoff.mockResolvedValueOnce({
      provider: "google",
      profile: { subject: "s" },
      tokens: {
        accessToken: "ya29.redeemed",
        refreshToken: "1//refresh",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      metadata: null,
    });
    const registry = makeRegistry();

    const res = await postRedeem(makeDeps(registry));

    expect(res.status).toBe(200);
    const conn = registry.find("google")[0];
    expect(conn).toBeDefined();
    expect(conn.grantState()).toBe("authorized");
  });

  it("reads a trusted-loopback guardian's redeem as a connect, which adds another account", async () => {
    const registry = makeRegistry();
    redeemRomeCloudOAuthHandoff.mockResolvedValueOnce({
      provider: "github",
      profile: { subject: "42" },
      tokens: { accessToken: "gho-1" },
      metadata: null,
    });
    await postRedeem(makeDeps(registry));
    const [first] = registry.find("github");

    resolveGuardianSession.mockResolvedValueOnce({ userId: "guardian-1", via: "loopback" });
    redeemRomeCloudOAuthHandoff.mockResolvedValueOnce({
      provider: "github",
      profile: { subject: "99" },
      tokens: { accessToken: "gho-2" },
      metadata: null,
    });
    const res = await postRedeem(makeDeps(registry));

    expect(res.status).toBe(200);
    expect(registry.find("github")).toHaveLength(2);
    expect(registry.find("github")[0]?.id).toBe(first!.id);
  });

  it("leaves the connection alone when a sign-in redeem reaches another account", async () => {
    const registry = makeRegistry();
    redeemRomeCloudOAuthHandoff.mockResolvedValueOnce({
      provider: "github",
      profile: { subject: "42" },
      tokens: { accessToken: "gho-1" },
      metadata: null,
    });
    await postRedeem(makeDeps(registry));
    const [first] = registry.find("github");

    redeemRomeCloudOAuthHandoff.mockResolvedValueOnce({
      provider: "github",
      profile: { subject: "99" },
      tokens: { accessToken: "gho-2" },
      metadata: null,
    });
    const res = await postRedeem(makeDeps(registry));

    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("ended");
    expect(registry.find("github").map((connection) => connection.id)).toEqual([first!.id]);
  });

  it("keeps a sign-in a sign-in when a session appeared during the round trip", async () => {
    const registry = makeRegistry();
    redeemRomeCloudOAuthHandoff.mockResolvedValueOnce({
      provider: "github",
      profile: { subject: "42" },
      tokens: { accessToken: "gho-1" },
      metadata: null,
    });
    await postRedeem(makeDeps(registry));
    const [first] = registry.find("github");

    // Another tab signed in while this attempt, started signed out, was away.
    rs.mocked(verifySession).mockReturnValueOnce({ userId: "guardian-1" } as never);
    redeemRomeCloudOAuthHandoff.mockResolvedValueOnce({
      provider: "github",
      profile: { subject: "99" },
      tokens: { accessToken: "gho-2" },
      metadata: null,
      intent: "sign-in",
    });
    const res = await postRedeem(makeDeps(registry));

    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("ended");
    expect(registry.find("github").map((connection) => connection.id)).toEqual([first!.id]);
  });

  it("fails the redeem when the ledger import throws — nothing reports connected", async () => {
    redeemRomeCloudOAuthHandoff.mockResolvedValueOnce({
      provider: "github",
      profile: { subject: "7", login: "octocat" },
      tokens: { accessToken: "gho_redeemed" },
      metadata: null,
    });
    const registry = makeRegistry();
    // Force the grant to fail: the grant must NOT reach authorized, and
    // no copy may be written.
    rs.spyOn(registry, "giveGrant").mockRejectedValueOnce(new Error("ledger down"));

    const res = await postRedeem(makeDeps(registry));

    expect(res.status).toBe(502);
    const conn = registry.find("github")[0];
    expect(conn?.grantState()).not.toBe("authorized");
    expect(syncProviderTokenFile).not.toHaveBeenCalled();
    expect(syncGithubShellIntegrationForProvider).not.toHaveBeenCalled();
  });

  it("fails the redeem when the redeemed bundle carries no usable token", async () => {
    redeemRomeCloudOAuthHandoff.mockResolvedValueOnce({
      provider: "github",
      profile: { subject: "7", login: "octocat" },
      tokens: { accessToken: "   " },
      metadata: null,
    });
    const registry = makeRegistry();

    const res = await postRedeem(makeDeps(registry));

    expect(res.status).toBe(502);
    expect(registry.find("github")[0]?.grantState()).not.toBe("authorized");
    expect(syncProviderTokenFile).not.toHaveBeenCalled();
  });

  it("fails the redeem when no registry is wired (ledger is the sole store)", async () => {
    redeemRomeCloudOAuthHandoff.mockResolvedValueOnce({
      provider: "github",
      profile: { subject: "7", login: "octocat" },
      tokens: { accessToken: "gho_redeemed" },
      metadata: null,
    });

    const res = await postRedeem(makeDeps(undefined));

    expect(res.status).toBe(502);
    // No store to write ⇒ nothing connected, and no copy is written.
    expect(syncProviderTokenFile).not.toHaveBeenCalled();
    expect(syncGithubShellIntegrationForProvider).not.toHaveBeenCalled();
  });
});
