import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import type { DrizzleDb } from "../../db/index.js";
import { oauthPendingAttempts } from "../../db/schema.js";
import { createTestDb } from "../../test/db.js";
import { setInstanceTokenInMemory } from "../../instance/instance-identity.js";
import {
  createRomeCloudOAuthStartRedirect,
  createRomeCloudOAuthStartUrl,
  redeemRomeCloudOAuthHandoff,
  refreshRomeCloudOAuthGrant,
} from "./rome-cloud-oauth.js";
import { RenewalUnavailable } from "../errors.js";

describe("Rome Cloud OAuth brokering", () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env.PANTHEON_BASE_ORIGIN = "https://rome-cloud.example";
    // The instance states its own origin authoritatively (no request inference),
    // so the broker callbackOrigin comes from config, not the incoming request.
    process.env.PANTHEON_INSTANCE_ORIGIN = "https://rome.local.test";
    delete process.env.PANTHEON_SLUG;
    setInstanceTokenInMemory(null);
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    setInstanceTokenInMemory(null);
    rs.restoreAllMocks();
  });

  describe("createRomeCloudOAuthStartUrl", () => {
    it("is available, as a same-origin relative path", () => {
      const link = createRomeCloudOAuthStartUrl("github");
      expect(link.available).toBe(true);
      expect(link.connectUrl).toBe("/api/oauth/github/start");
    });

    it("asks the start route to repair a broken connection when told to reconnect", () => {
      expect(createRomeCloudOAuthStartUrl("github", { reconnect: true }).connectUrl).toBe(
        "/api/oauth/github/start?reconnect=1",
      );
      expect(createRomeCloudOAuthStartUrl("github", { reconnect: false }).connectUrl).toBe(
        "/api/oauth/github/start",
      );
    });

    it("leaves Shopify's install link alone on a reconnect", () => {
      expect(createRomeCloudOAuthStartUrl("shopify", { reconnect: true }).connectUrl).toBe(
        createRomeCloudOAuthStartUrl("shopify").connectUrl,
      );
    });

    it("sends Shopify to Shopify's install link, which asks for the store", () => {
      const link = createRomeCloudOAuthStartUrl("shopify");
      expect(link.available).toBe(true);
      expect(link.connectUrl).toBe(
        "https://admin.shopify.com/oauth/install?client_id=c7248430857716e104a01db512ed40ed",
      );
    });

    it("is unavailable when Rome Cloud is not configured", () => {
      delete process.env.PANTHEON_BASE_ORIGIN;
      delete process.env.PANTHEON_DOMAIN;
      const link = createRomeCloudOAuthStartUrl("github");
      expect(link.available).toBe(false);
      expect(link.connectUrl).toBeNull();
    });
  });

  describe("createRomeCloudOAuthStartRedirect", () => {
    let db: DrizzleDb;
    let close: () => void;

    beforeEach(() => {
      ({ db, close } = createTestDb());
    });

    afterEach(() => close());

    it("targets /connections/:provider/authorize with no tenant", async () => {
      const url = await createRomeCloudOAuthStartRedirect(db, "github");
      const parsed = new URL(url);

      expect(parsed.pathname).toBe("/connections/github/authorize");
      expect(parsed.searchParams.has("tenant")).toBe(false);
      expect(parsed.searchParams.get("callbackOrigin")).toBe("https://rome.local.test");
      expect(parsed.searchParams.get("state")).toBeTruthy();
      expect(parsed.searchParams.get("code_challenge")).toBeTruthy();
    });

    it("omits the reconnect flag for a plain connect", async () => {
      const url = await createRomeCloudOAuthStartRedirect(db, "github");
      expect(new URL(url).searchParams.has("reconnect")).toBe(false);
    });

    it("carries reconnect=1 through to the authorize URL when reconnecting", async () => {
      const url = await createRomeCloudOAuthStartRedirect(db, "github", { reconnect: true });
      expect(new URL(url).searchParams.get("reconnect")).toBe("1");
    });

    it("names the store on the authorize URL for Shopify", async () => {
      const url = await createRomeCloudOAuthStartRedirect(db, "shopify", {
        shop: "acme.myshopify.com",
      });
      const parsed = new URL(url);
      expect(parsed.pathname).toBe("/connections/shopify/authorize");
      expect(parsed.searchParams.get("shop")).toBe("acme.myshopify.com");
    });

    it("omits the store for providers that don't authorize per store", async () => {
      const url = await createRomeCloudOAuthStartRedirect(db, "github");
      expect(new URL(url).searchParams.has("shop")).toBe(false);
    });

    it("persists an empty tenant sentinel on the pending attempt", async () => {
      await createRomeCloudOAuthStartRedirect(db, "github");
      const [row] = await db.select().from(oauthPendingAttempts);
      expect(row.tenant).toBe("");
    });
  });

  describe("redeemRomeCloudOAuthHandoff", () => {
    let db: DrizzleDb;
    let close: () => void;

    beforeEach(() => {
      ({ db, close } = createTestDb());
    });

    afterEach(() => close());

    async function startState(): Promise<string> {
      const startUrl = await createRomeCloudOAuthStartRedirect(db, "github");
      return new URL(startUrl).searchParams.get("state")!;
    }

    function stubRedeemFetch() {
      const fetchMock = rs.fn(async (_input: unknown, _init?: { body?: string }) => {
        return new Response(
          JSON.stringify({ provider: "github", tokens: { accessToken: "tok" } }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      });
      rs.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }

    it("refuses to redeem when the instance is not enrolled", async () => {
      const state = await startState();
      stubRedeemFetch();
      await expect(redeemRomeCloudOAuthHandoff(db, "handoff-code", state)).rejects.toThrow(
        /not enrolled/i,
      );
    });

    it("surfaces the broker's error_description over the bare OAuth error code", async () => {
      setInstanceTokenInMemory("romeinst_test-token");
      const state = await startState();
      rs.stubGlobal(
        "fetch",
        rs.fn(
          async () =>
            new Response(
              JSON.stringify({
                error: "invalid_grant",
                error_description: "This sign-in link expired before Rome could redeem it.",
              }),
              { status: 400, headers: { "Content-Type": "application/json" } },
            ),
        ),
      );

      await expect(redeemRomeCloudOAuthHandoff(db, "handoff-code", state)).rejects.toThrow(
        /expired before Rome could redeem/i,
      );
    });

    it("falls back to the bare OAuth error code when the broker sends no description", async () => {
      setInstanceTokenInMemory("romeinst_test-token");
      const state = await startState();
      rs.stubGlobal(
        "fetch",
        rs.fn(
          async () =>
            new Response(JSON.stringify({ error: "invalid_grant" }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );

      await expect(redeemRomeCloudOAuthHandoff(db, "handoff-code", state)).rejects.toThrow(
        "invalid_grant",
      );
    });

    it("POSTs an RFC 8693 token-exchange to /connections/token with the instance bearer", async () => {
      setInstanceTokenInMemory("romeinst_test-token");
      const state = await startState();
      const fetchMock = stubRedeemFetch();

      await redeemRomeCloudOAuthHandoff(db, "handoff-code", state);

      const [input, init] = fetchMock.mock.calls[0] as [
        URL,
        { headers: Record<string, string>; body: string },
      ];
      expect(String(input)).toBe("https://rome-cloud.example/connections/token");
      expect(init.headers.Authorization).toBe("Bearer romeinst_test-token");

      const body = JSON.parse(init.body);
      expect(body.grant_type).toBe("urn:ietf:params:oauth:grant-type:token-exchange");
      expect(body.subject_token).toBe("handoff-code");
      expect(body.code_verifier).toBeTruthy();
      expect(body).not.toHaveProperty("tenant");
    });

    it("answers what the attempt was started for", async () => {
      setInstanceTokenInMemory("romeinst_test-token");
      const signIn = new URL(
        await createRomeCloudOAuthStartRedirect(db, "github", { intent: "sign-in" }),
      ).searchParams.get("state")!;
      const older = await startState();
      stubRedeemFetch();

      await expect(redeemRomeCloudOAuthHandoff(db, "h-1", signIn)).resolves.toMatchObject({
        intent: "sign-in",
      });
      await expect(redeemRomeCloudOAuthHandoff(db, "h-2", older)).resolves.toMatchObject({
        intent: null,
      });
    });
  });

  describe("refreshRomeCloudOAuthGrant", () => {
    function stubFetch(impl: () => Promise<Response>) {
      const fetchMock = rs.fn(async (_input: unknown, _init?: RequestInit) => impl());
      rs.stubGlobal("fetch", fetchMock);
      return fetchMock;
    }
    const json = (body: unknown, status: number) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    const complete = {
      accessToken: "shpat_new",
      refreshToken: "shprt_new",
      expiresAt: "2026-10-21T07:00:00.000Z",
    };

    beforeEach(() => {
      setInstanceTokenInMemory("romeinst_test-token");
    });

    it("posts a refresh_token grant with a timeout and returns the bundle", async () => {
      const fetchMock = stubFetch(async () => json({ provider: "shopify", tokens: complete }, 200));
      await expect(refreshRomeCloudOAuthGrant("shopify", "shprt_old")).resolves.toEqual(complete);
      const init = fetchMock.mock.calls[0][1];
      expect(JSON.parse(init?.body as string)).toEqual({
        grant_type: "refresh_token",
        provider: "shopify",
        refresh_token: "shprt_old",
      });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    });

    it("reports a Rome Cloud that can't answer as RenewalUnavailable", async () => {
      for (const status of [429, 503]) {
        stubFetch(async () => json({ error: "temporarily_unavailable" }, status));
        await expect(refreshRomeCloudOAuthGrant("shopify", "shprt_old")).rejects.toBeInstanceOf(
          RenewalUnavailable,
        );
      }
      stubFetch(async () => {
        throw new TypeError("fetch failed");
      });
      await expect(refreshRomeCloudOAuthGrant("shopify", "shprt_old")).rejects.toBeInstanceOf(
        RenewalUnavailable,
      );
    });

    it("reports a body that fails mid-read as RenewalUnavailable", async () => {
      stubFetch(async () => {
        const body = new ReadableStream({
          start(controller) {
            controller.error(new Error("socket hang up"));
          },
        });
        return new Response(body, { status: 200 });
      });
      await expect(refreshRomeCloudOAuthGrant("shopify", "shprt_old")).rejects.toBeInstanceOf(
        RenewalUnavailable,
      );
    });

    it("keeps a Rome Cloud that rejects this instance's credentials retryable", async () => {
      for (const status of [401, 403]) {
        stubFetch(async () => json({ error: "invalid_token" }, status));
        await expect(refreshRomeCloudOAuthGrant("shopify", "shprt_old")).rejects.toBeInstanceOf(
          RenewalUnavailable,
        );
      }
      setInstanceTokenInMemory(null);
      await expect(refreshRomeCloudOAuthGrant("shopify", "shprt_old")).rejects.toBeInstanceOf(
        RenewalUnavailable,
      );
    });

    it("keeps a malformed 200 retryable", async () => {
      stubFetch(async () => new Response("<html>maintenance</html>", { status: 200 }));
      await expect(refreshRomeCloudOAuthGrant("shopify", "shprt_old")).rejects.toBeInstanceOf(
        RenewalUnavailable,
      );
      stubFetch(async () => json({ provider: "shopify", tokens: {} }, 200));
      await expect(refreshRomeCloudOAuthGrant("shopify", "shprt_old")).rejects.toBeInstanceOf(
        RenewalUnavailable,
      );
    });

    it("keeps a refresh answer missing its refresh token, expiry, or token retryable", async () => {
      const partials = [
        { accessToken: "shpat_new", expiresAt: complete.expiresAt },
        { accessToken: "shpat_new", refreshToken: "shprt_new" },
        { ...complete, accessToken: " " },
        { ...complete, expiresAt: "not a date" },
      ];
      for (const tokens of partials) {
        stubFetch(async () => json({ provider: "shopify", tokens }, 200));
        await expect(refreshRomeCloudOAuthGrant("shopify", "shprt_old")).rejects.toBeInstanceOf(
          RenewalUnavailable,
        );
      }
    });

    it("takes a Notion refresh that states no expiry, but not one missing its refresh token", async () => {
      const notion = { accessToken: "ntn_new", refreshToken: "ntn_refresh_new", expiresAt: null };
      stubFetch(async () => json({ provider: "notion", tokens: notion }, 200));
      await expect(refreshRomeCloudOAuthGrant("notion", "ntn_refresh")).resolves.toEqual(notion);
      for (const tokens of [
        { accessToken: "ntn_new", expiresAt: null },
        { ...notion, expiresAt: "not a date" },
      ]) {
        stubFetch(async () => json({ provider: "notion", tokens }, 200));
        await expect(refreshRomeCloudOAuthGrant("notion", "ntn_refresh")).rejects.toBeInstanceOf(
          RenewalUnavailable,
        );
      }
    });

    it("reports a refusal as a plain error, so the grant needs a reconnect", async () => {
      stubFetch(async () =>
        json({ error: "invalid_grant", error_description: "Reconnect it in Rome." }, 400),
      );
      const error = await refreshRomeCloudOAuthGrant("shopify", "shprt_old").catch((e) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(RenewalUnavailable);
      expect(error.message).toMatch(/Reconnect it in Rome/);
    });
  });
});
