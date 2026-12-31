// OAuth-provider teardown through the registry-native
// DELETE routes (superseding `POST /integrations/:provider/disconnect`).
//
// Tearing down a Rome Cloud-OAuth provider revokes the grant-ledger credential
// (so the registry's connection state relocks). The route does not clear the tmpfs
// file / gh shell auth itself: the registry tells of the revoked
// credential, and github/shell-copies.ts clears them. What writes the copies is faked so
// nothing hits the disk or spawns `gh`; a real ConnectionRegistry holding an authorized
// grant proves the revoke happens, GitHub's copies are cleared off the transition,
// and that is best-effort (a failed clear does not block the teardown).

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";

const {
  syncProviderTokenFile,
  clearProviderTokenFile,
  syncGithubShellIntegrationForProvider,
  clearGithubShellIntegrationForProvider,
} = rs.hoisted(() => ({
  syncProviderTokenFile: rs.fn(async (..._a: unknown[]) => {}),
  clearProviderTokenFile: rs.fn(async (..._a: unknown[]) => {}),
  syncGithubShellIntegrationForProvider: rs.fn(async (..._a: unknown[]) => {}),
  clearGithubShellIntegrationForProvider: rs.fn(async (..._a: unknown[]) => {}),
}));

// Both the sync and clear halves are stubbed: `makeAuthorizedRegistry` imports a
// bundle (→ copies written) before the test tears down (→ copies cleared).
rs.mock("../../connections/oauth/provider-token-files.js", () => ({
  syncOtherGithubTokenFiles: rs.fn(async () => {}),
  githubTokenUsage: rs.fn(() => []),
  syncProviderTokenFile,
  clearProviderTokenFile,
}));
rs.mock("../../connections/oauth/github-shell-integration.js", () => ({
  syncGithubShellIntegrationForProvider,
  clearGithubShellIntegrationForProvider,
}));
rs.mock("../../connections/oauth/oauth-providers.js", () => ({
  OAUTH_PROVIDERS: ["google", "github"],
  GITHUB_PROVIDERS: new Set(["github"]),
  isOAuthProvider: (value: string) => ["google", "github"].includes(value),
  getEnabledOAuthProviders: () => ["github", "google"],
  isEnabledOAuthProvider: () => true,
  OAUTH_PROVIDER_DESCRIPTORS: {
    google: { label: "Google", description: "" },
    github: { label: "GitHub", description: "" },
  },
}));

import { createTestDb, type TestDb } from "../../test/db.js";
import { DrizzleConnectionsRepository } from "../../connections/repository-db.js";
import { ConnectionRegistry } from "../../connections/registry.js";
import { keepGithubShellCopies } from "../../connections/github/shell-copies.js";
import { importProviderBundle } from "../../connections/providers-import.js";
import { oauthDescriptor } from "../../connections/oauth/test-descriptor.js";
import type { ApiDeps } from "../deps.js";
import { connectionsRoutes } from "./connections.js";

// A fresh drizzle-backed ledger per test; opened DBs are closed after each test.
const openDbs: Array<() => void> = [];
function openDb(): TestDb["db"] {
  const { db, close } = createTestDb();
  openDbs.push(close);
  return db;
}

function makeLedger(): DrizzleConnectionsRepository {
  return new DrizzleConnectionsRepository(openDb());
}

/** A registry with all three providers registered and `provider` authorized. */
async function makeAuthorizedRegistry(provider: "github" | "google"): Promise<ConnectionRegistry> {
  const repository = makeLedger();
  const registry = new ConnectionRegistry({ repository });
  keepGithubShellCopies(registry, repository);
  for (const p of ["github", "google"] as const) {
    registry.register(oauthDescriptor(p));
  }
  await importProviderBundle(registry, provider, { accessToken: "tok_live" });
  return registry;
}

function request(deps: ApiDeps, path: string) {
  const app = new Hono().route("/", connectionsRoutes(deps));
  return app.request(path, {
    method: "DELETE",
    headers: { "sec-fetch-site": "same-origin" },
  });
}

describe("OAuth teardown via /connections DELETE routes", () => {
  beforeEach(() => {
    rs.clearAllMocks();
  });
  afterEach(() => {
    while (openDbs.length) openDbs.pop()?.();
  });

  it.each([
    ["github", "user"],
    ["google", "user"],
  ] as const)("disconnecting %s ends the connection, and clears the copies only GitHub has", async (provider, grant) => {
    const registry = await makeAuthorizedRegistry(provider);
    const conn = registry.find(provider)[0];
    expect(conn.auth.grants()[grant]).toBe("authorized");
    clearProviderTokenFile.mockClear();
    clearGithubShellIntegrationForProvider.mockClear();

    const res = await request(
      { db: openDb(), connectionRegistry: registry } as unknown as ApiDeps,
      `/connections/${conn.id}`,
    );

    expect(res.status).toBe(200);
    expect(registry.find(provider)).toHaveLength(0);
    // Cleared off the revoke transition (not the route directly).
    const cleared = provider === "github" ? [["github"]] : [];
    expect(clearProviderTokenFile.mock.calls).toEqual(cleared);
    expect(clearGithubShellIntegrationForProvider.mock.calls).toEqual(cleared);
  });

  it("still 200s when clearing the copies fails (revoke completes first)", async () => {
    clearProviderTokenFile.mockRejectedValueOnce(new Error("tmpfs gone"));
    const registry = await makeAuthorizedRegistry("github");
    const conn = registry.find("github")[0];

    const res = await request(
      { db: openDb(), connectionRegistry: registry } as unknown as ApiDeps,
      `/connections/${conn.id}`,
    );

    expect(res.status).toBe(200);
    // The revoke wrote the ledger before the copies were cleared, so the disconnect
    // stands despite that failure (which the registry swallows).
    expect(registry.find("github")).toHaveLength(0);
  });
});
