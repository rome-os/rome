// The Rome Cloud-OAuth connection-state descriptors (github/google/
// shopify), exercised over a REAL ConnectionRegistry + drizzle grant ledger. This
// descriptors own grant state and Google's Core-only Gmail Actor. The contracts under test are:
//
//   1. Shape: one grant per provider (github/google `user`, shopify `store`),
//      Gmail Act for Google, with other providers using their token-file paths.
//   2. Grant lifecycle: import → authorized; revoke → unauthorized.
//   3. Boot rehydration: a fresh registry over the same ledger rehydrates the
//      authorized grant on load().
//   4. romeCloudOAuth at-load renew: an EXPIRED credential (google's and
//      shopify's tokens do expire) renews via the scheme. With no refresh wired
//      it answers "needs-fix" and the grant degrades until the guardian
//      reconnects; with a refresh wired (shopify) the grant renews.
//   5. Shopify's setup asks which store to connect before the redirect, and an
//      expiring grant renews ahead of expiry.

import { afterEach, describe, expect, it, rs } from "@rstest/core";

// The descriptor's custody hook writes the tmpfs token file + spawns `gh` off
// every authorized/revoke transition. These tests exercise grant state, not
// custody, so stub both custody libs to keep them off the real disk / `gh`
// binary (which would clobber a developer's real gh auth on revoke). Custody
// firing itself is covered in registry-lifecycle.test.ts.
rs.mock("./github-shell-integration.js", () => ({
  syncGithubShellIntegrationForProvider: rs.fn(async () => {}),
  clearGithubShellIntegrationForProvider: rs.fn(async () => {}),
}));
rs.mock("./provider-token-files.js", () => ({
  syncProviderTokenFile: rs.fn(async () => {}),
  clearProviderTokenFile: rs.fn(async () => {}),
}));

import type { OAuthProvider } from "./oauth-providers.js";
import { createTestDb } from "../../test/db.js";
import { DrizzleConnectionsRepository } from "../repository-db.js";
import type { ConnectionsRepository } from "../repository.js";
import { ConnectionRegistry } from "../registry.js";
import { RenewalUnavailable } from "../errors.js";
import type { SetupContext, SetupForm, SetupInteraction } from "../setup/types.js";
import type { Credential } from "../types.js";
import { makeOAuthProviderDescriptor, makeOAuthProviderSetup } from "./descriptor.js";

function credential(material: Record<string, string>): Credential {
  return { material, expiresAt: "never" };
}

// A fresh drizzle-backed connections repository per test;
// opened DBs are closed after each test.
const openDbs: Array<() => void> = [];
function makeLedger(): ConnectionsRepository {
  const { db, close } = createTestDb();
  openDbs.push(close);
  return new DrizzleConnectionsRepository(db);
}

const CASES: Array<[OAuthProvider, string, Record<string, string>]> = [
  ["github", "user", { accessToken: "gho_live" }],
  ["google", "user", { accessToken: "ya29.live", refreshToken: "1//refresh" }],
  ["shopify", "store", { accessToken: "shpat_live", refreshToken: "shprt_live" }],
  ["microsoft", "user", { accessToken: "eyJ.live", refreshToken: "M.refresh" }],
  ["notion", "workspace", { accessToken: "ntn_live", refreshToken: "ntn_refresh" }],
];

describe("OAuth connection kinds' display labels", () => {
  it("name each kind as a person reads it, not by its id", () => {
    expect(
      (["github", "google", "shopify", "microsoft", "notion"] as const).map(
        (provider) => makeOAuthProviderDescriptor(provider).label,
      ),
    ).toEqual(["GitHub", "Gmail", "Shopify", "Outlook", "Notion"]);
  });
});

describe("OAuth profile revival", () => {
  it("revives GitHub's stored schema: login is the handle, committer identity fields survive", () => {
    const revive = makeOAuthProviderDescriptor("github").reviveProfile;
    expect(revive).toBeDefined();
    const display = revive?.({
      subject: "12345",
      login: "octocat",
      displayName: "The Octocat",
      email: "octo@example.com",
      avatarUrl: "https://example.com/octo.png",
      scopes: ["repo", "read:user"],
    });
    expect(display?.displayName).toBe("The Octocat");
    expect(display?.handle).toBe("octocat");
    expect(display?.email).toBe("octo@example.com");
    expect(display?.avatarUrl).toBe("https://example.com/octo.png");
    // subject/scopes are owner-side profile data, not display surface.
    expect(display && Object.keys(display)).not.toContain("subject");
  });

  it("revives Google's stored schema: OIDC identity with no handle", () => {
    const revive = makeOAuthProviderDescriptor("google").reviveProfile;
    const display = revive?.({
      subject: "sub-789",
      displayName: "Ada Lovelace",
      email: "ada@example.com",
      avatarUrl: "https://example.com/ada.png",
    });
    expect(display?.displayName).toBe("Ada Lovelace");
    expect(display?.email).toBe("ada@example.com");
    expect(display?.avatarUrl).toBe("https://example.com/ada.png");
    expect(display?.handle).toBeUndefined();
  });

  it.each(CASES)("keeps a sparse but valid %s profile sparse", (provider) => {
    const revive = makeOAuthProviderDescriptor(provider).reviveProfile;
    const display = revive?.({ email: "ada@example.com" });
    expect(display?.email).toBe("ada@example.com");
    expect(display?.displayName).toBeUndefined();
    expect(display?.handle).toBeUndefined();
    expect(display?.avatarUrl).toBeUndefined();

    const empty = revive?.({});
    expect(empty?.displayName).toBeUndefined();
    expect(empty?.handle).toBeUndefined();
  });

  it.each(
    CASES,
  )("rejects reviving a %s record whose values no longer match the schema — never a silently sparse display", (provider) => {
    const revive = makeOAuthProviderDescriptor(provider).reviveProfile;
    expect(() => revive?.({ displayName: 42 })).toThrow();
    expect(() => revive?.({ email: "" })).toThrow();
  });

  it("revives Shopify's stored schema: the myshopify.com domain is the handle", () => {
    const revive = makeOAuthProviderDescriptor("shopify").reviveProfile;
    const display = revive?.({
      subject: "acme.myshopify.com",
      login: "acme.myshopify.com",
      displayName: "Acme Goods",
      email: "owner@example.com",
      scopes: ["read_products"],
    });
    expect(display?.displayName).toBe("Acme Goods");
    expect(display?.handle).toBe("acme.myshopify.com");
    expect(display?.email).toBe("owner@example.com");
    expect(display?.avatarUrl).toBeUndefined();
    // A store has no avatar: the schema refuses one.
    expect(() => revive?.({ avatarUrl: "https://example.com/a.png" })).toThrow();
  });

  it("revives Microsoft's stored schema: OIDC identity, no handle or avatar", () => {
    const revive = makeOAuthProviderDescriptor("microsoft").reviveProfile;
    const display = revive?.({
      subject: "pairwise-subject",
      displayName: "Ada Lovelace",
      email: "ada@example.com",
      scopes: ["Mail.Read", "Mail.Send"],
    });
    expect(display?.displayName).toBe("Ada Lovelace");
    expect(display?.email).toBe("ada@example.com");
    expect(display?.handle).toBeUndefined();
    expect(() => revive?.({ avatarUrl: "https://example.com/a.png" })).toThrow();
  });

  it("revives Notion's stored schema: the workspace name is the handle", () => {
    const revive = makeOAuthProviderDescriptor("notion").reviveProfile;
    const display = revive?.({
      subject: "bot-1",
      login: "Acme",
      displayName: "Ada Lovelace",
      email: "ada@example.com",
      avatarUrl: "https://example.com/ada.png",
    });
    expect(display).toEqual({
      displayName: "Ada Lovelace",
      handle: "Acme",
      email: "ada@example.com",
      avatarUrl: "https://example.com/ada.png",
    });
    expect(() => revive?.({ teamId: "T1" })).toThrow();
  });

  it("gives Google, Microsoft and Notion a Core-only Actor and no other provider one", () => {
    for (const provider of ["github", "google", "shopify", "microsoft", "notion"] as const) {
      expect(Boolean(makeOAuthProviderDescriptor(provider).capabilities?.actor)).toBe(
        provider === "google" || provider === "microsoft" || provider === "notion",
      );
    }
  });

  it("rejects reviving a stored record carrying keys outside the connectionKind's schema", () => {
    const github = makeOAuthProviderDescriptor("github").reviveProfile;
    expect(() => github?.({ login: "octocat", teamId: "T123" })).toThrow();
    // `login` is a GitHub/Shopify key; Google's schema deliberately has no handle.
    const google = makeOAuthProviderDescriptor("google").reviveProfile;
    expect(() => google?.({ login: "octocat" })).toThrow();
  });
});

describe.each(
  CASES,
)("OAuth connection-state descriptor [%s, drizzle ledger]", (provider, grant, material) => {
  afterEach(() => {
    rs.restoreAllMocks();
    while (openDbs.length) openDbs.pop()?.();
  });

  it(`declares one \`${grant}\` grant and a Core-only Actor for Google, Microsoft and Notion`, async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register(makeOAuthProviderDescriptor(provider));
    const conn = await registry.connect(provider);

    expect(conn.connectionKind).toBe(provider);
    expect(conn.auth.grants()).toEqual({ [grant]: "unauthorized" });
    // A mail Actor is built only after authorization.
    expect(conn.act).toBeNull();
    expect(conn.isUnlocked("chat")).toBe(false);
    expect(conn.watch).toBeNull();
    expect(conn.status()).toEqual({
      chat: { state: "unsupported" },
      act:
        provider === "google" || provider === "microsoft" || provider === "notion"
          ? { state: "needs-auth", missingGrants: [grant] }
          : { state: "unsupported" },
      watch: { state: "unsupported" },
    });
  });

  it("attaches the setup to the grant only when setup deps are given", () => {
    // State-only descriptor (no setup deps): no setup.
    expect(makeOAuthProviderDescriptor(provider).auth.setup).toBeUndefined();
    // Wired descriptor (#1611): the grant carries a setup coroutine.
    const wired = makeOAuthProviderDescriptor(provider, {
      beginRedirect: async () => "https://broker/authorize?state=s",
      redeem: async () => ({ credential: { material: { accessToken: "t" }, expiresAt: "never" } }),
    });
    expect(typeof wired.auth.setup).toBe("function");
  });

  it("authorizes the grant on import", async () => {
    const registry = new ConnectionRegistry({ repository: makeLedger() });
    registry.register(makeOAuthProviderDescriptor(provider));
    const conn = await registry.connect(provider);

    await registry.giveGrant(conn.connectionKind, conn.id, grant, credential(material));
    expect(conn.auth.grants()[grant]).toBe("authorized");
  });

  it("rehydrates the authorized grant on a fresh registry over the same ledger", async () => {
    const ledger = makeLedger();

    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register(makeOAuthProviderDescriptor(provider));
    const conn = await registry.connect(provider);
    await registry.giveGrant(conn.connectionKind, conn.id, grant, credential(material));

    // Second registry over the SAME ledger: boot rehydration restores the grant.
    const registry2 = new ConnectionRegistry({ repository: ledger });
    registry2.register(makeOAuthProviderDescriptor(provider));
    await registry2.load();

    const rehydrated = registry2.find(provider)[0];
    expect(rehydrated).toBeDefined();
    expect(rehydrated.auth.grants()[grant]).toBe("authorized");
  });

  it("loads an EXPIRED credential as it is, and the renewal pass degrades it: romeCloudOAuth renew answers fix", async () => {
    const ledger = makeLedger();

    const registry = new ConnectionRegistry({ repository: ledger });
    registry.register(makeOAuthProviderDescriptor(provider));
    const conn = await registry.connect(provider);
    // A bundle that carried an explicit expiry, now past (google's tokens
    // always do; github only if the provider ever sends one).
    await registry.giveGrant(conn.connectionKind, conn.id, grant, {
      material,
      expiresAt: new Date(Date.now() - 60_000),
    });
    expect(conn.auth.grants()[grant]).toBe("authorized");

    // Boot: load() keeps the expired credential. The renewal pass renews it
    // once via the scheme — romeCloudOAuth has no refresh exchange, so renew()
    // answers "needs-fix" and the grant degrades until the guardian re-runs
    // the OAuth flow.
    const registry2 = new ConnectionRegistry({ repository: ledger });
    registry2.register(makeOAuthProviderDescriptor(provider));
    await registry2.load();
    expect(registry2.find(provider)[0].auth.grants()[grant]).toBe("authorized");

    await registry2.renewExpiring(60_000);
    expect(registry2.find(provider)[0].auth.grants()[grant]).toBe("degraded");
  });
});

describe("OAuth setup", () => {
  const ctx: SetupContext = {
    step: (_label, fn) => fn(new AbortController().signal),
    signal: new AbortController().signal,
  };

  function scriptedInteraction(answers: string[]) {
    const prompts: Array<SetupForm & { error?: string }> = [];
    const interact: SetupInteraction = {
      prompt: async (form) => {
        prompts.push(form);
        return { shop: answers.shift() ?? "" };
      },
      show: () => {},
      redirect: async () => ({ handoff: "handoff-code", state: "state-1" }),
    };
    return { interact, prompts };
  }

  function deps() {
    const beginRedirect = rs.fn(async (_opts?: { shop?: string }) => "https://broker/authorize");
    return {
      beginRedirect,
      redeem: async () => ({
        credential: { material: { accessToken: "t" }, expiresAt: "never" as const },
      }),
    };
  }

  it("asks for the Shopify store, re-asks on a bad answer, and names it on the redirect", async () => {
    const d = deps();
    const { interact, prompts } = scriptedInteraction(["acme.com", "https://Acme.myshopify.com/"]);

    await makeOAuthProviderSetup("shopify", d)(interact, ctx);

    expect(prompts).toHaveLength(2);
    expect(prompts[0].error).toBeUndefined();
    // The dialog shows what to type even where it leaves other guidance out.
    expect(prompts[0].instructionsNeeded).toBe(true);
    expect(prompts[1].error).toMatch(/myshopify\.com/);
    expect(d.beginRedirect).toHaveBeenCalledWith({ shop: "acme.myshopify.com" });
  });

  it("goes straight to the redirect for a provider that isn't per store", async () => {
    const d = deps();
    const { interact, prompts } = scriptedInteraction([]);

    await makeOAuthProviderSetup("github", d)(interact, ctx);

    expect(prompts).toHaveLength(0);
    expect(d.beginRedirect).toHaveBeenCalledWith(undefined);
  });

  it("refuses to start, sending the guardian nowhere, while the setup is blocked", async () => {
    const d = { ...deps(), blockedBy: () => "GitHub (whole account) is connected." };
    const { interact } = scriptedInteraction([]);

    await expect(makeOAuthProviderSetup("github_app", d)(interact, ctx)).rejects.toThrow(
      "GitHub (whole account) is connected.",
    );
    expect(d.beginRedirect).not.toHaveBeenCalled();
  });
});

describe.each([
  "shopify",
  "google",
  // A Notion grant expires only when Notion's token response states a lifetime.
  "notion",
] as const)("expiring OAuth grant renewal [%s, drizzle ledger]", (provider) => {
  const grant = { google: "user", shopify: "store", notion: "workspace" }[provider];
  afterEach(() => {
    rs.restoreAllMocks();
    while (openDbs.length) openDbs.pop()?.();
  });

  const setupDeps = (refresh: (refreshToken: string) => Promise<Credential>) => ({
    beginRedirect: async () => "https://broker/authorize",
    redeem: async () => ({ credential: credential({ accessToken: "t" }) }),
    refresh,
  });

  function renewed(): Credential {
    return {
      material: { accessToken: "shpat_new", refreshToken: "shprt_new" },
      expiresAt: new Date(Date.now() + 60 * 60_000),
    };
  }

  async function connectedRegistry(
    ledger: ConnectionsRepository,
    refresh: (refreshToken: string) => Promise<Credential>,
    expiresInMs: number,
  ) {
    // Retries of a renewal Rome Cloud cannot answer wait 1, 2 and 4 ms.
    const registry = new ConnectionRegistry({
      repository: ledger,
      backoff: { baseMs: 1, maxMs: 1 },
    });
    registry.register(makeOAuthProviderDescriptor(provider, setupDeps(refresh)));
    const conn = await registry.connect(provider);
    await registry.giveGrant(conn.connectionKind, conn.id, grant, {
      material: { accessToken: "shpat_old", refreshToken: "shprt_old" },
      expiresAt: new Date(Date.now() + expiresInMs),
    });
    return { registry, conn };
  }

  async function storedAccessToken(ledger: ConnectionsRepository, connectionId: string) {
    const record = await ledger.grantOf(connectionId);
    const material = record?.credential?.material;
    return material?.kind === "inline" ? material.record.accessToken : undefined;
  }

  it("renews an expired grant load kept through the refresh on the renewal pass", async () => {
    const ledger = makeLedger();
    const refresh = rs.fn(async () => renewed());
    const { conn } = await connectedRegistry(ledger, refresh, -60_000);

    const registry2 = new ConnectionRegistry({ repository: ledger });
    registry2.register(makeOAuthProviderDescriptor(provider, setupDeps(refresh)));
    await registry2.load();
    expect(refresh).not.toHaveBeenCalled();

    await registry2.renewExpiring(60_000);
    expect(refresh).toHaveBeenCalledWith("shprt_old");
    expect(registry2.find(provider)[0].auth.grants()[grant]).toBe("authorized");
    expect(await storedAccessToken(ledger, conn.id)).toBe("shpat_new");
  });

  it("renews a grant that expires within the window, and leaves a later one alone", async () => {
    const ledger = makeLedger();
    const refresh = rs.fn(async () => renewed());
    const { registry, conn } = await connectedRegistry(ledger, refresh, 5 * 60_000);

    await registry.renewExpiring(60_000);
    expect(refresh).not.toHaveBeenCalled();

    await registry.renewExpiring(10 * 60_000);
    expect(refresh).toHaveBeenCalledWith("shprt_old");
    expect(conn.auth.grants()[grant]).toBe("authorized");
    expect(await storedAccessToken(ledger, conn.id)).toBe("shpat_new");
  });

  it("breaks a still-valid grant whose early refresh is refused", async () => {
    const ledger = makeLedger();
    const refresh = rs.fn(async (): Promise<Credential> => {
      throw new Error("invalid_grant");
    });
    const { registry, conn } = await connectedRegistry(ledger, refresh, 5 * 60_000);

    await registry.renewExpiring(10 * 60_000);

    expect(refresh).toHaveBeenCalled();
    expect(conn.auth.grants()[grant]).toBe("degraded");
  });

  it("keeps a still-valid grant when an early refresh gets no answer, so the next pass can retry", async () => {
    const ledger = makeLedger();
    const refresh = rs.fn(async (): Promise<Credential> => {
      throw new RenewalUnavailable("Rome Cloud OAuth refresh did not complete.");
    });
    const { registry, conn } = await connectedRegistry(ledger, refresh, 5 * 60_000);

    await registry.renewExpiring(10 * 60_000);

    expect(refresh).toHaveBeenCalled();
    expect(conn.auth.grants()[grant]).toBe("authorized");
    expect(await storedAccessToken(ledger, conn.id)).toBe("shpat_old");
  });

  it("keeps an expired grant when Rome Cloud can't answer, and renews it on a later pass", async () => {
    const ledger = makeLedger();
    const refresh = rs.fn(async (): Promise<Credential> => {
      throw new RenewalUnavailable("Rome Cloud OAuth refresh did not complete.");
    });
    const { registry, conn } = await connectedRegistry(ledger, refresh, -1_000);

    await registry.renewExpiring(10 * 60_000);
    expect(conn.auth.grants()[grant]).toBe("authorized");

    refresh.mockImplementation(async () => renewed());
    await registry.renewExpiring(10 * 60_000);
    expect(conn.auth.grants()[grant]).toBe("authorized");
    expect(await storedAccessToken(ledger, conn.id)).toBe("shpat_new");
  });

  it("recovers an expired grant once Rome Cloud accepts the instance again", async () => {
    // A 401 from Rome Cloud rejects the instance, not the Shopify grant, so the
    // refresh reports it as unavailable and the grant must survive until the
    // instance authenticates again.
    const ledger = makeLedger();
    const refresh = rs.fn(async (): Promise<Credential> => {
      throw new RenewalUnavailable("invalid_token");
    });
    const { registry, conn } = await connectedRegistry(ledger, refresh, -1_000);

    await registry.renewExpiring(10 * 60_000);
    await registry.renewExpiring(10 * 60_000);
    expect(conn.auth.grants()[grant]).toBe("authorized");

    refresh.mockImplementation(async () => renewed());
    await registry.renewExpiring(10 * 60_000);
    expect(await storedAccessToken(ledger, conn.id)).toBe("shpat_new");
  });

  it("keeps an expired grant at boot when Rome Cloud can't answer", async () => {
    const ledger = makeLedger();
    const unavailable = rs.fn(async (): Promise<Credential> => {
      throw new RenewalUnavailable("Rome Cloud OAuth refresh did not complete.");
    });
    await connectedRegistry(ledger, unavailable, -60_000);

    const registry2 = new ConnectionRegistry({ repository: ledger });
    registry2.register(makeOAuthProviderDescriptor(provider, setupDeps(unavailable)));
    await registry2.load();

    expect(registry2.find(provider)[0].auth.grants()[grant]).toBe("authorized");
  });

  it("never lets a renewal in flight overwrite a reconnect that lands meanwhile", async () => {
    const ledger = makeLedger();
    let finishRefresh!: () => void;
    const refresh = rs.fn(
      () =>
        new Promise<Credential>((resolve) => {
          finishRefresh = () => resolve(renewed());
        }),
    );
    const { registry, conn } = await connectedRegistry(ledger, refresh, 5 * 60_000);

    // The renewal holds the grant while Rome Cloud is slow to answer...
    const renewal = registry.renewExpiring(10 * 60_000);
    await rs.waitFor(() => expect(refresh).toHaveBeenCalled());
    // ...and the guardian reconnects in the meantime.
    const reconnect = registry.giveGrant(
      provider,
      conn.id,
      grant,
      {
        material: { accessToken: "shpat_reconnected", refreshToken: "shprt_reconnected" },
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
      undefined,
    );
    finishRefresh();
    await Promise.all([renewal, reconnect]);

    expect(await storedAccessToken(ledger, conn.id)).toBe("shpat_reconnected");
  });

  it("degrades a grant that has already expired when the refresh fails", async () => {
    const ledger = makeLedger();
    const refresh = rs.fn(async (): Promise<Credential> => {
      throw new Error("refresh token revoked");
    });
    const { registry, conn } = await connectedRegistry(ledger, refresh, -1_000);

    await registry.renewExpiring(10 * 60_000);

    expect(conn.auth.grants()[grant]).toBe("degraded");
  });
});
