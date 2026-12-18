import { type Context, Hono } from "hono";
import { getCookie } from "hono/cookie";
import { COOKIE_NAME, issueGuardianSession, verifySession } from "../../access/auth.js";
import { getGuardianAuthState } from "../../access/guardian-auth-state.js";
import { resolveGuardianSession } from "../../access/guardian-session.js";
import {
  getEnabledOAuthProviders,
  isEnabledOAuthProvider,
  normalizeShopifyShopDomain,
  OAUTH_PROVIDER_DESCRIPTORS,
  SHOPIFY_INSTALL_URL,
} from "../../connections/oauth/oauth-providers.js";
import {
  createRomeCloudOAuthStartRedirect,
  createRomeCloudOAuthStartUrl,
  redeemRomeCloudOAuthHandoff,
} from "../../connections/oauth/rome-cloud-oauth.js";
import { importProviderBundle } from "../../connections/providers-import.js";
import type { OAuthAttemptIntent } from "../../db/schema.js";
import { GUARDIAN_OWNER } from "../../webchat/owner.js";
import type { ApiDeps } from "../deps.js";

/** The Shopify card, where a signed-out browser finishes a Shopify-initiated install. */
const SHOPIFY_SETTINGS_PATH = "/settings/connections/shopify";

/** An attempt the login page starts (`?intent=sign-in`) signs in to Rome,
 *  even when the browser holds a session by the time the guardian clicks.
 *  Any other attempt started by a recognized guardian connects a provider,
 *  and one started by anyone else signs in. Recognized the way the guardian is
 *  everywhere, trusted loopback included. */
async function attemptIntentOf(c: Context, db: ApiDeps["db"]): Promise<OAuthAttemptIntent> {
  if (c.req.query("intent") === "sign-in") return "sign-in";
  return (await resolveGuardianSession(c, db)) ? "connect" : "sign-in";
}

export function oauthRoutes(deps: ApiDeps): Hono {
  const app = new Hono();

  // A connect the guardian starts here, from a chat's connect card when it
  // names `chatId`: what Rome posts once it is connected goes there. Only the
  // guardian connects through these routes.
  const rememberOrigin = (provider: string, chatId: string | undefined) =>
    deps.connectOrigins?.remember(provider, {
      owner: GUARDIAN_OWNER,
      ...(chatId?.trim() ? { chatId: chatId.trim() } : {}),
    });

  app.get("/oauth/providers", async (c) => {
    const providers = getEnabledOAuthProviders().map((provider) => {
      const descriptor = OAUTH_PROVIDER_DESCRIPTORS[provider];
      const romeCloudLink = createRomeCloudOAuthStartUrl(provider);

      return {
        provider,
        label: descriptor.label,
        description: descriptor.description,
        connectUrl: romeCloudLink.connectUrl,
        available: romeCloudLink.available,
        unavailableReason: romeCloudLink.unavailableReason,
      };
    });

    c.header("Cache-Control", "no-store");
    return c.json({
      providers,
      // Back-compat with older dashboard clients: this field always reports `true`.
      encryptionConfigured: true,
    });
  });

  app.get("/oauth/:provider/start", async (c) => {
    const provider = c.req.param("provider");
    if (!isEnabledOAuthProvider(provider)) {
      return c.json({ error: "Unsupported provider." }, 404);
    }
    // Shopify authorizes per store. Rome Cloud's Shopify install page names the
    // store here once Shopify has installed the app. A link without a valid
    // store goes to Shopify's install link, where Shopify asks which store.
    let shop: string | undefined;
    if (provider === "shopify") {
      const shopDomain = normalizeShopifyShopDomain(c.req.query("shop"));
      if (!shopDomain) {
        return c.redirect(SHOPIFY_INSTALL_URL, 303);
      }
      // `/api/oauth/*` is public so the sign-in providers can start here, and a
      // redeem with no session signs the browser in. Connecting a store is the
      // guardian's call, so a signed-out browser goes to the Shopify card
      // instead: the dashboard sends it to sign in and returns it there with
      // the store named.
      if (!(await resolveGuardianSession(c, deps.db))) {
        return c.redirect(`${SHOPIFY_SETTINGS_PATH}?shop=${encodeURIComponent(shopDomain)}`, 303);
      }
      shop = shopDomain;
    }

    try {
      const reconnect = c.req.query("reconnect") === "1";
      const intent = await attemptIntentOf(c, deps.db);
      const redirectUrl = await createRomeCloudOAuthStartRedirect(deps.db, provider, {
        reconnect,
        ...(shop ? { shop } : {}),
        intent,
      });
      if (intent === "connect") rememberOrigin(provider, c.req.query("chatId"));
      return c.redirect(redirectUrl, 303);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to start OAuth flow.";
      return c.json({ error: message }, 503);
    }
  });

  app.post("/oauth/:provider/start", async (c) => {
    const provider = c.req.param("provider");
    if (!isEnabledOAuthProvider(provider)) {
      return c.json({ error: "Unsupported provider." }, 404);
    }
    if (provider === "shopify") {
      return c.json({ error: `Connect Shopify from Shopify: ${SHOPIFY_INSTALL_URL}` }, 400);
    }

    try {
      const reconnect = c.req.query("reconnect") === "1";
      const intent = await attemptIntentOf(c, deps.db);
      const redirectUrl = await createRomeCloudOAuthStartRedirect(deps.db, provider, {
        reconnect,
        intent,
      });
      if (intent === "connect") rememberOrigin(provider, c.req.query("chatId"));
      c.header("Cache-Control", "no-store");
      return c.json({ redirectUrl });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to start OAuth flow.";
      return c.json({ error: message }, 503);
    }
  });

  app.post("/oauth/redeem", async (c) => {
    const body = await c.req.json<{ handoff?: unknown; state?: unknown }>().catch(() => null);
    if (!body) {
      return c.json({ error: "Invalid request body." }, 400);
    }

    const handoff = typeof body.handoff === "string" ? body.handoff.trim() : "";
    const state = typeof body.state === "string" ? body.state.trim() : "";
    if (!handoff) {
      return c.json({ error: "handoff is required." }, 400);
    }
    if (!state) {
      return c.json({ error: "state is required." }, 400);
    }

    const guardian = await getGuardianAuthState(deps.db);
    if (!guardian.exists || !guardian.userId) {
      return c.json({ error: "Guardian account has not been created yet." }, 412);
    }

    try {
      const redeemed = await redeemRomeCloudOAuthHandoff(deps.db, handoff, state);

      // The grant ledger is the sole OAuth store: import the provider's bundle
      // into the grant so it holds both the connection state and the non-secret
      // grant outcome (login, display name, email, avatar, scopes, Slack's
      // `teamId`) alongside the credential in one write. The grant transition
      // drives the registry's custody hook, which materializes the tmpfs token
      // file and gh/git shell auth fire-and-forget; the route never touches
      // those artifacts. Re-importing the same bundle is a no-op.
      //
      // Fail-closed: the ledger is the only place the credential lives, so an
      // import that doesn't land must fail the redeem — otherwise the response
      // would report connected while nothing holds the credential.
      //
      // A failed redeem fails the whole OAuth flow: `redeemRomeCloudOAuthHandoff`
      // has already spent the one-time handoff, so recovery is to re-initiate
      // Connect, not retry this call. We don't stage the bundle to make the
      // spent handoff replayable — the realistic failure (a bundle with no
      // usable token) needs a fresh authorization anyway.
      if (!deps.connectionRegistry) {
        throw new Error("Connection registry is unavailable; cannot record the grant.");
      }
      // Default to an empty profile when the provider returned no identity, so the
      // grant still records a grant outcome — scopes and Slack's teamId come
      // from the token bundle even when the identity fields are sparse.
      // A redeem either connects a provider or signs in to Rome. Signing in
      // never disturbs a connection, so one that reaches another account
      // grants nothing. The attempt says which it was started for, so a
      // session that changed during the round trip cannot turn a sign-in into
      // a connect. An attempt started before Rome recorded that falls back to
      // the session now.
      const existingSession = verifySession(getCookie(c, COOKIE_NAME) ?? "");
      const connecting = redeemed.intent
        ? redeemed.intent === "connect"
        : existingSession !== null || (await attemptIntentOf(c, deps.db)) === "connect";
      // Set when the redeem reached another account and ended the connection.
      let ended = false;
      const imported = await importProviderBundle(
        deps.connectionRegistry,
        redeemed.provider,
        redeemed.tokens,
        redeemed.profile ?? {},
        {
          signIn: !connecting,
          onEnded: () => {
            ended = true;
          },
        },
      );
      if (!imported) {
        throw new Error("OAuth redemption produced no usable credential for the grant ledger.");
      }

      // A connecting guardian lands on that connection's own page, the
      // surface that shows the grant it just granted.
      const nextPath = connecting
        ? `/settings/connections/${encodeURIComponent(redeemed.provider)}`
        : guardian.onboardingComplete
          ? "/"
          : "/onboard";

      // Linking a provider must preserve the existing Cloud subject and signed login claim.
      if (!connecting || !existingSession) issueGuardianSession(c, guardian.userId);
      if (!connecting) deps.loginUsage.recordLogin("oauth");

      c.header("Cache-Control", "no-store");
      return c.json({
        ok: true,
        provider: redeemed.provider,
        nextPath,
        ...(ended ? { ended: true } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "OAuth handoff redemption failed.";
      return c.json({ error: message }, 502);
    }
  });

  return app;
}
