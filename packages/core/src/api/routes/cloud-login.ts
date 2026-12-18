import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { verifyIdToken } from "@rome-os/libs/oidc";
import { createPkce } from "@rome-os/libs/pkce";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import {
  COOKIE_NAME,
  VISITOR_COOKIE_NAME,
  createGuardianSession,
  issueGuardianSession,
  shouldSecureCookie,
} from "../../access/auth.js";
import {
  createCloudGuardian,
  getGuardianAuthState,
  setGuardianAccount,
} from "../../access/guardian-auth-state.js";
import {
  guardianSeatCreated,
  logStepFailure,
  memberContext,
  renameGuardianIn,
  seatAccounts,
} from "../../access/application/members.js";
import {
  backgroundNote,
  followRequest,
  readOnboardingSurvey,
  type OnboardingSurvey,
} from "../../instance/cloud-onboarding.js";
import {
  applySetupDefaults,
  defaultGuardianName,
  writeGuardianBackground,
} from "../../instance/guardian-profile/index.js";
import {
  isInstanceLinked,
  isValidInstanceToken,
  persistInstanceToken,
} from "../../instance/instance-identity.js";
import { deriveInstanceOrigin } from "../../instance/instance-env.js";
import { getInstanceOrigin, getRomeCloudOrigin } from "../../instance/rome-cloud-origin.js";
import { resolveInstanceSlug } from "../../instance/runtime.js";
import { resolveGuardianSession } from "../../access/guardian-session.js";
import { createLogger } from "../../logger.js";
import type { ApiDeps } from "../deps.js";
import { createVisitorSessionEnvelope, issueVisitorSession } from "../../access/auth.js";
import { hasPendingEmailInvite, redeemInvite } from "../../access/team-invites.js";
import { normalizeVisitorEmail } from "../../access/visitor-email.js";
import { VisitorProfilesRepository } from "../../access/visitor-profiles.js";
import {
  admitVisitor,
  dashboardErrorRedirect,
  type PendingVisitorLoginDraft,
  pendingErrorRedirect,
  recordVisitorSignIn,
} from "./visitor-auth.js";

const log = createLogger("api:cloud-login");

// Cloud guardian sign-in via the standard OAuth surface: one
// `/oauth2/authorize` → `/oauth2/token` round trip, with the identity
// assertion an asymmetrically-signed `id_token` verified via JWKS. The
// browser leg authenticates a *guardian* against their Rome Cloud account.
// One callback covers both instance states:
//
//   - Vanilla (no instance token): request scope `openid instance:enroll`. The
//     token leg returns the `id_token` AND mints the durable instance token, so a
//     single code enrolls the instance and identifies the guardian in one shot.
//   - Bound (instance token present): request scope `openid`. The token leg
//     returns just the `id_token`.
//
// Rome Cloud proves who signed in; Rome decides the role from its own guardian
// seat (`seatRefuses`). Both legs check the verified `sub` against it, and
// sign-in never moves the seat. A member's sign-in, in a browser or on the
// phone, ends at the same callback and never touches the seat. A token that fails verification
// (bad signature, wrong `iss`/`aud`, nonce mismatch, expiry) fails the
// sign-in closed; the local password fallback covers a Rome Cloud outage, so
// the owner is never locked out of their own box.

const CALLBACK_PATH = "/api/auth/cloud/callback";
const PENDING_TTL_MS = 10 * 60_000;
// Ties a browser sign-in attempt to the browser that started it. Without it, a
// callback URL finished under someone else's Rome Cloud account could be handed
// to a victim and sign them into that account (login CSRF). Over HTTPS the
// cookie takes the `__Host-` prefix, so a sibling `<slug>` host under the same
// parent domain cannot plant it.
const LOGIN_STATE_COOKIE = "rome_cloud_login_state";
// Must match Rome Cloud's OAUTH_CLIENT_ID. The single OAuth client is "a Rome
// instance" — every instance runs the same core — so this is a fixed
// constant, not a per-instance value; it becomes the `id_token` audience.
const OAUTH_CLIENT_ID = "rome-instance";
// Asks Rome Cloud to name whichever account signs in, not only the owner. A
// Rome Cloud without it refuses a request that carries an unknown scope, so
// the guardian's sign-in sends it only when Rome Cloud lists it. A visitor's
// sign-in always sends it, because it has no other request to make.
const ANY_ACCOUNT_SCOPE = "rome:any_account";
const DISCOVERY_TTL_MS = 10 * 60_000;
const DISCOVERY_TIMEOUT_MS = 3_000;
const DISCOVERY_RETRY_MS = 60_000;

// Every callback outcome redirects to one of these constant internal paths —
// never anything derived from the request — so the callback can't be turned into
// an open redirector. Success bounces to the dashboard root (a hard navigation so
// the SPA re-bootstraps with the new session). A sign-in that creates the seat
// lands in the Concierge's main chat instead: setup is already complete, and
// that chat is where it asks the Concierge to follow the services they chose.
// Failures return to /login, the cloud-default
// sign-in entry: whatever the instance state, the retry affordance and the error
// banner live there.
const SUCCESS_PATH = "/";
const MAIN_CHAT_PATH = "/message";
const LOGIN_PATH = "/login";
// How long the first sign-in waits for the signup survey before going on without it.
const DEFAULT_SURVEY_TIMEOUT_MS = 5_000;

interface PendingLogin {
  channel: "browser" | "native";
  /** The request carried `ANY_ACCOUNT_SCOPE`, so the code may name any account. */
  anyAccount: boolean;
  /** Set when an app, an invite link or the member sign-in started the
   *  attempt: it ends in a visitor session and never touches the seat. */
  visitor?: PendingVisitorLoginDraft;
  verifier: string;
  nonce: string;
  redirectUri: string;
  expiresAt: number;
}

// state nonce -> pending attempt. In-process and short-lived: the flow completes
// in one browser round-trip, and a stale entry is swept on the next access.
const pending = new Map<string, PendingLogin>();

function createPendingLogin(
  channel: PendingLogin["channel"],
  redirectUri: string,
  anyAccount = false,
  visitor?: PendingVisitorLoginDraft,
  now = Date.now(),
): { state: string; nonce: string; challenge: string; expiresAt: number } {
  sweepExpired(now);
  const pkce = createPkce();
  const state = randomBytes(16).toString("base64url");
  const nonce = randomBytes(16).toString("base64url");
  const expiresAt = now + PENDING_TTL_MS;
  pending.set(state, {
    channel,
    anyAccount,
    visitor,
    verifier: pkce.verifier,
    nonce,
    redirectUri,
    expiresAt,
  });
  return { state, nonce, challenge: pkce.challenge, expiresAt };
}

function setLoginStateCookie(c: Context, state: string): void {
  const secure = shouldSecureCookie(c.req.raw);
  setCookie(c, LOGIN_STATE_COOKIE, state, {
    httpOnly: true,
    secure,
    // Lax still sends it on Rome Cloud's top-level redirect back to the callback.
    sameSite: "Lax",
    path: "/",
    maxAge: PENDING_TTL_MS / 1000,
    ...(secure && { prefix: "host" as const }),
  });
}

function readLoginStateCookie(c: Context): string | undefined {
  return shouldSecureCookie(c.req.raw)
    ? getCookie(c, LOGIN_STATE_COOKIE, "host")
    : getCookie(c, LOGIN_STATE_COOKIE);
}

function clearLoginStateCookie(c: Context): void {
  const secure = shouldSecureCookie(c.req.raw);
  deleteCookie(c, LOGIN_STATE_COOKIE, {
    path: "/",
    secure,
    ...(secure && { prefix: "host" as const }),
  });
}

function sweepExpired(now: number): void {
  for (const [state, entry] of pending) {
    if (entry.expiresAt <= now) pending.delete(state);
  }
}

function successRedirect(): string {
  return `${SUCCESS_PATH}?cloud=success`;
}

// Errors land back on /login, the cloud-default sign-in entry, regardless of
// instance state — that page carries the retry button and renders the reason.
function errorRedirect(reason: string): string {
  return `${LOGIN_PATH}?cloud=error&reason=${reason}`;
}

interface TokenResponse {
  id_token?: unknown;
  favor_viewer_token?: unknown;
  instance_token?: unknown;
  instance_id?: unknown;
}

// Test seam: the only network the flow touches is Rome Cloud's `/oauth2/token`
// exchange and the `/oauth2/jwks` fetch inside `verifyIdToken`. Injecting one
// `fetch` lets the route be driven end-to-end over HTTP without a live Rome Cloud.
// Production passes nothing and gets the real global.
export interface CloudLoginSeams {
  fetchImpl?: typeof fetch;
  /** How long the first sign-in waits for the signup survey. */
  surveyTimeoutMs?: number;
}

export function cloudLoginRoutes(deps: ApiDeps, seams: CloudLoginSeams = {}): Hono {
  return createCloudLogin(deps, seams).routes;
}

export interface CloudLogin {
  routes: Hono;
  /** Starts a visitor's attempt on this sign-in. Answers null when this Rome
   *  has no Rome Cloud to ask. */
  beginVisitorSignIn(c: Context, entry: PendingVisitorLoginDraft): string | null;
}

export function createCloudLogin(deps: ApiDeps, seams: CloudLoginSeams = {}): CloudLogin {
  const app = new Hono();
  const fetchImpl = seams.fetchImpl ?? globalThis.fetch;
  const surveyTimeoutMs = seams.surveyTimeoutMs ?? DEFAULT_SURVEY_TIMEOUT_MS;

  // The scope encodes intent: a box with no instance token is binding for the
  // first time (`instance:enroll` mints its token at the token leg); one
  // that already holds a token is just signing a user in (`openid`).
  app.post("/auth/cloud/start", async (c) => {
    if (!(await deps.isCloudAuthEnabled())) {
      return c.json({ error: "cloud_auth_disabled" }, 404);
    }

    const origin = getRomeCloudOrigin();
    if (!origin) {
      return c.json({ error: "pantheon_origin_unconfigured" }, 503);
    }

    // The instance states its own address for the callback rather than inferring
    // it from the request (see getInstanceOrigin / instance-enroll for the
    // forwarded-host reasoning these flows share).
    const redirectUri = new URL(CALLBACK_PATH, getInstanceOrigin()).toString();

    // A first bind keeps the owner-only request: its code also enrolls the box.
    const anyAccount = isInstanceLinked() && (await listsAnyAccountScope(origin));
    const attempt = createPendingLogin("browser", redirectUri, anyAccount);
    setLoginStateCookie(c, attempt.state);

    const scope = !isInstanceLinked()
      ? "openid instance:enroll"
      : anyAccount
        ? `openid ${ANY_ACCOUNT_SCOPE}`
        : "openid";

    const authorizeUrl = authorizeRequest(origin, redirectUri, scope, attempt);
    // "Use another account" on the login page: Rome Cloud lets the person
    // choose an account instead of signing in the one it already has.
    const body = (await c.req.json().catch(() => null)) as { chooseAccount?: unknown } | null;
    if (body?.chooseAccount === true) authorizeUrl.searchParams.set("prompt", "select_account");

    return c.json({ authorizeUrl: authorizeUrl.toString() });
  });

  function authorizeRequest(
    origin: string,
    redirectUri: string,
    scope: string,
    attempt: { state: string; nonce: string; challenge: string },
  ): URL {
    const authorizeUrl = new URL("/oauth2/authorize", origin);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", OAUTH_CLIENT_ID);
    authorizeUrl.searchParams.set("redirect_uri", redirectUri);
    authorizeUrl.searchParams.set("scope", scope);
    authorizeUrl.searchParams.set("state", attempt.state);
    authorizeUrl.searchParams.set("code_challenge", attempt.challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("nonce", attempt.nonce);
    authorizeUrl.searchParams.set("instance_name", hostname());
    return authorizeUrl;
  }

  // An app, an invite link and the member sign-in start here, so they make the
  // same round trip as the guardian and are bound to the browser the same way.
  function beginVisitorSignIn(c: Context, entry: PendingVisitorLoginDraft): string | null {
    const origin = getRomeCloudOrigin();
    // Not gated on the guardian's Rome Cloud sign-in being on, nor on this Rome
    // being linked: a Rome whose guardian signs in with a password, or one Rome
    // Cloud does not know yet, still lets visitors in this way. Rome Cloud is
    // not asked first whether it names any account, because a visitor has no
    // other way in.
    if (!origin) return null;
    const redirectUri = new URL(CALLBACK_PATH, getInstanceOrigin()).toString();
    const attempt = createPendingLogin("browser", redirectUri, true, entry);
    setLoginStateCookie(c, attempt.state);
    return authorizeRequest(origin, redirectUri, `openid ${ANY_ACCOUNT_SCOPE}`, attempt).toString();
  }

  // Native does not open the instance callback in a WebView. It asks Core for
  // the same PKCE-bound request, has Rome Cloud mint a code for an owned hosted
  // instance, then returns that code to `/native/complete`.
  app.post("/auth/cloud/native/start", async (c) => {
    c.header("Cache-Control", "no-store");
    const body = (await c.req.json().catch(() => null)) as { role?: unknown } | null;
    if (body?.role === "visitor") return nativeMemberStart(c);
    if (!(await deps.isCloudAuthEnabled())) {
      return c.json({ error: "cloud_auth_disabled" }, 404);
    }
    if (!isInstanceLinked()) {
      return c.json({ error: "instance_not_enrolled" }, 409);
    }
    if (!getRomeCloudOrigin()) {
      return c.json({ error: "pantheon_origin_unconfigured" }, 503);
    }

    const instanceOrigin = getInstanceOrigin();
    const redirectUri = new URL(CALLBACK_PATH, instanceOrigin).toString();
    const attempt = createPendingLogin("native", redirectUri);

    return c.json(nativeRequest(instanceOrigin, redirectUri, "openid", attempt));
  });

  // A member's sign-in on the phone. Like a member's in a browser, it does
  // not wait for the guardian's Rome Cloud sign-in to be on, and it may name
  // any account, because a member has no other way in.
  async function nativeMemberStart(c: Context) {
    if (
      !deps.dashboardAccessState.hasSignInEmails() &&
      !(await hasPendingEmailInvite(deps.dashboardAccessStore))
    ) {
      return c.json({ error: "dashboard_not_cloud_email_restricted" }, 404);
    }
    if (!getRomeCloudOrigin()) {
      return c.json({ error: "pantheon_origin_unconfigured" }, 503);
    }
    const instanceOrigin = getInstanceOrigin();
    const redirectUri = new URL(CALLBACK_PATH, instanceOrigin).toString();
    const attempt = createPendingLogin("native", redirectUri, true, {
      scope: "dashboard",
      next: SUCCESS_PATH,
    });
    return c.json(
      nativeRequest(instanceOrigin, redirectUri, `openid ${ANY_ACCOUNT_SCOPE}`, attempt),
    );
  }

  // What the phone sends Rome Cloud for a code, and when the attempt ends.
  function nativeRequest(
    instanceOrigin: string,
    redirectUri: string,
    scope: string,
    attempt: { state: string; nonce: string; challenge: string; expiresAt: number },
  ) {
    return {
      authorization_request: {
        response_type: "code",
        client_id: OAUTH_CLIENT_ID,
        redirect_uri: redirectUri,
        scope,
        state: attempt.state,
        code_challenge: attempt.challenge,
        code_challenge_method: "S256",
        nonce: attempt.nonce,
      },
      origin: instanceOrigin,
      expires_at: new Date(attempt.expiresAt).toISOString(),
    };
  }

  app.post("/auth/cloud/native/complete", async (c) => {
    c.header("Cache-Control", "no-store");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const state = typeof body?.state === "string" ? body.state : null;
    const code = typeof body?.code === "string" ? body.code : null;
    const presentedIssuer = typeof body?.iss === "string" ? body.iss : null;
    const entry = state ? pending.get(state) : undefined;
    // A missing attempt is stale whichever sign-in made it, so the phone
    // starts again instead of reading a refusal.
    if (!state || !entry || entry.channel !== "native") {
      return c.json({ error: "invalid_state" }, 400);
    }
    const visitor = entry.visitor;
    if (!visitor && !(await deps.isCloudAuthEnabled())) {
      return c.json({ error: "cloud_auth_disabled" }, 404);
    }
    pending.delete(state);
    if (entry.expiresAt <= Date.now()) {
      return c.json({ error: "invalid_state" }, 400);
    }
    if (!code) {
      return c.json({ error: "invalid_grant" }, 400);
    }

    const issuer = getRomeCloudOrigin();
    if (!issuer) {
      return c.json({ error: "cloud_unavailable" }, 503);
    }
    if (presentedIssuer !== issuer) {
      return c.json({ error: "unverified_identity" }, 401);
    }

    try {
      const exchange = await exchangeToken({
        origin: issuer,
        code,
        verifier: entry.verifier,
        redirectUri: entry.redirectUri,
        anyAccount: entry.anyAccount,
      });
      if (!exchange.ok) {
        return exchange.status >= 400 && exchange.status < 500
          ? c.json({ error: "invalid_grant" }, 400)
          : c.json({ error: "cloud_unavailable" }, 503);
      }
      const identity = await verifyCloudIdentity(exchange.tokens, issuer, entry);
      if (!identity) {
        return c.json({ error: "unverified_identity" }, 401);
      }
      if (visitor) return await nativeMemberSession(c, visitor, identity, exchange.tokens);

      // The phone carries no guardian session, so it links a seat only where
      // Rome Cloud has already checked the owner.
      // The native request never asks for any account, so on the hosted origin
      // Rome Cloud hands a code to the owner only.
      if (await seatRefuses(identity.accountId, "native", hostedRedirect(entry.redirectUri))) {
        return c.json({ error: "not_owner" }, 403);
      }
      const guardian = await getGuardianAuthState(deps.db);
      if (guardian.exists) {
        await setGuardianAccount(deps.db, identity.accountId, identity.email, identity.avatarUrl);
        await reloadDashboardAccess();
      } else {
        await createGuardianSeat(identity);
      }

      const session = createGuardianSession(identity.accountId, true);
      deps.loginUsage.recordLogin("rome_cloud_native");
      return c.json({
        cookie_name: COOKIE_NAME,
        session_token: session.token,
        expires_at: session.expiresAt,
        origin: getInstanceOrigin(),
        role: "owner",
      });
    } catch (err) {
      log.warn("native cloud login errored", {
        error: err instanceof Error ? err.message : String(err),
      });
      return c.json({ error: "cloud_unavailable" }, 503);
    }
  });

  // Every outcome redirects to a constant path with a `cloud` marker; only
  // success sets the session cookie.
  app.get("/auth/cloud/callback", async (c) => {
    // A visitor's attempt ends here whether or not the guardian's does.
    const forVisitor = pending.get(c.req.query("state") ?? "")?.visitor !== undefined;
    if (!forVisitor && !(await deps.isCloudAuthEnabled())) {
      return c.json({ error: "cloud_auth_disabled" }, 404);
    }

    // Whether this is a vanilla (enroll-and-bind) or bound (sign-in) round trip
    // depends on local state and decides whether we expect an instance token back.
    const vanilla = !isInstanceLinked();

    const state = c.req.query("state");
    const code = c.req.query("code");
    const oauthError = c.req.query("error");

    // Fail closed on the state echo before trusting anything else.
    const entry = state ? pending.get(state) : undefined;
    if (!state || !entry || entry.channel !== "browser") {
      // Leaves the attempt cookie alone: a stray or stale callback must not
      // break a sign-in this browser still has in flight.
      return c.redirect(errorRedirect("state"));
    }
    // Consumed whatever the cookie says: a callback that reached a real
    // attempt from the wrong browser burns it, so it can't be replayed.
    pending.delete(state);
    // A visitor's failed attempt goes back to the page that started it.
    const visitor = entry.visitor;
    const fail = (reason: string) =>
      c.redirect(visitor ? pendingErrorRedirect(visitor, reason) : errorRedirect(reason));
    // Expiry first: the attempt cookie expires with the attempt, so checking it
    // first would report a slow sign-in as a mismatch instead of a timeout.
    if (entry.expiresAt <= Date.now()) {
      return fail("expired");
    }
    if (readLoginStateCookie(c) !== state) {
      log.warn("cloud login callback state not bound to this browser");
      return fail("state");
    }
    clearLoginStateCookie(c);
    if (oauthError || !code) {
      // `access_denied` is Rome Cloud's not-owner refusal: the human proved a
      // Rome Cloud identity, it just isn't the account that owns this box.
      // The error redirect carries `iss` like every authorize response
      // (RFC 9207); validate it before acting on the error, same as below.
      if (oauthError === "access_denied") {
        const issuer = getRomeCloudOrigin();
        const issParam = c.req.query("iss");
        if (!issuer || issParam !== issuer) {
          log.warn("access_denied redirect with missing/mismatched iss", {
            expected: issuer,
            got: issParam ?? null,
          });
          return fail("iss");
        }
        return visitor ? fail("denied") : notOwnerRedirect(c);
      }
      return fail("denied");
    }

    // The `id_token` issuer is Rome Cloud's origin — the same origin we fetch JWKS
    // from and validate the redirect's `iss` against. Must be known.
    const issuer = getRomeCloudOrigin();
    if (!issuer) {
      return fail("unconfigured");
    }

    // RFC 9207 mix-up protection: Rome Cloud always appends `iss` to the redirect,
    // so a missing one is as suspicious as a wrong one — both fail closed. The
    // id_token's own `iss` is still validated below; this is the redirect-layer
    // guard RFC 9207 exists for.
    const issParam = c.req.query("iss");
    if (!issParam || issParam !== issuer) {
      log.warn("cloud login iss missing or mismatch", { expected: issuer, got: issParam ?? null });
      return fail("iss");
    }

    try {
      const exchange = await exchangeToken({
        origin: issuer,
        code,
        verifier: entry.verifier,
        redirectUri: entry.redirectUri,
        anyAccount: entry.anyAccount,
      });
      if (!exchange.ok || typeof exchange.tokens.id_token !== "string") {
        log.warn("token exchange failed or returned no id_token");
        return fail("exchange");
      }
      const tokens = exchange.tokens;

      const identity = await verifyCloudIdentity(tokens, issuer, entry);
      if (!identity) {
        return fail("unverified");
      }
      if (visitor) return await signInVisitor(c, visitor, identity, tokens);
      const { accountId, email: accountEmail, avatarUrl: accountAvatarUrl } = identity;

      // Checked before a vanilla box persists the instance token, so a refused
      // account never links the box either.
      // A code that may name any account says nothing about who owns a hosted
      // box, so there only Rome Cloud's own word makes or links the seat. Its
      // word that the account is not the owner counts on any hosted sign-in.
      // Without either, Rome Cloud hands a code at the hosted origin to the
      // owner only, and that owner's sign-in repairs a seat with no account.
      // Off the hosted origin Rome Cloud has always handed a code to any
      // account and names no owner, so there the guardian's own session
      // links the seat, as it did before any account could be asked for.
      const hosted = hostedRedirect(entry.redirectUri);
      const ownerOnly = hosted && (entry.anyAccount || identity.romeOwner === false);
      const owner = identity.romeOwner === true;
      const mayLink = ownerOnly
        ? owner
        : hosted || (await resolveGuardianSession(c, deps.db)) !== null;
      const refusal = await seatRefuses(accountId, "browser", mayLink, !ownerOnly || owner);
      // A seat with no account is linked by its guardian signing in with the
      // password first. An invited member still goes on to the visitor flow.
      if (refusal) {
        const email = normalizeVisitorEmail(accountEmail);
        const member = email !== null && deps.dashboardAccessState.isCloudEmailAllowed(email);
        const invite =
          email !== null &&
          !member &&
          (await hasPendingEmailInvite(deps.dashboardAccessStore, email));
        if (refusal === "link_required" && !member && !invite) return fail("link_required");
        if (entry.anyAccount) {
          if (!member && !invite) return fail("not_owner");
          const signedIn = await signInMember(c, identity, tokens, invite);
          if (signedIn) return signedIn;
        }
        return notOwnerRedirect(c);
      }

      // Vanilla: the token leg also minted the durable instance token. Persist it
      // before issuing the session so an enrolled box never lacks its credential.
      if (vanilla) {
        const instanceToken = tokens.instance_token;
        if (!isValidInstanceToken(typeof instanceToken === "string" ? instanceToken : null)) {
          return fail("malformed");
        }
        const linked = await persistInstanceToken(deps.settingsRepo, instanceToken as string);
        if (linked?.status === "key_conflict") return fail("key_conflict");
        if (linked && linked.status !== "ok") {
          log.warn("cloud login enrolled but the signer key is not registered yet", {
            status: linked.status,
          });
        }
        void deps.provisionAfterLink?.();
        log.info("cloud login enrolled instance", { accountId });
      }

      // The seat is bound to this account, or it has none and the guardian is
      // signed in. Stamp it as the explicit-login binding; on an existing
      // username/password instance this IS the link — the accountId lands on
      // the guardian row, the local password stays.
      await setGuardianAccount(deps.db, accountId, accountEmail, accountAvatarUrl);
      await reloadDashboardAccess();
      return await finishSignedIn(c, identity);
    } catch (err) {
      // A network throw at any leg is non-terminal: offer retry/local fallback.
      log.warn("cloud login errored", {
        error: err instanceof Error ? err.message : String(err),
      });
      return fail("network");
    }
  });

  // Rome decides the role from its own records, and sign-in never moves the
  // seat. The seat's account signs in as the guardian. A seat with no recorded
  // account (a password-only Rome) is linked only when `mayLink`: the guardian
  // is signed in, or Rome Cloud has already checked the owner. A bare Rome
  // Cloud sign-in cannot claim it otherwise. A Rome with no seat is a first
  // connect, and its first account becomes the guardian. Returns why the
  // account is refused, or null when it signs in as the guardian.
  async function seatRefuses(
    accountId: string,
    channel: PendingLogin["channel"],
    mayLink: boolean,
    mayCreate = true,
  ): Promise<"not_owner" | "link_required" | null> {
    const guardian = await getGuardianAuthState(deps.db);
    if (!guardian.exists) {
      if (mayCreate) return null;
      log.warn("cloud login refused: only the owner makes the seat of a hosted instance", {
        channel,
        accountId,
      });
      return "not_owner";
    }
    if (guardian.accountId === accountId) return null;
    if (guardian.accountId === null && mayLink) return null;
    // The seat's account beside the refused one lets support tell a stale
    // binding from a real non-owner.
    log.warn("cloud login refused: account does not own this instance", {
      channel,
      accountId,
      recordedAccountId: guardian.accountId,
    });
    return guardian.accountId === null ? "link_required" : "not_owner";
  }

  /** Whether the code comes back to this box's hosted origin. */
  function hostedRedirect(redirectUri: string): boolean {
    const slug = resolveInstanceSlug();
    const hosted = slug ? deriveInstanceOrigin(slug) : null;
    return hosted !== null && new URL(redirectUri).origin === hosted;
  }

  // Whether Rome Cloud lists the any-account scope. Kept for a while per
  // origin. A failed lookup answers no and is asked again within a minute, so
  // the sign-in goes on as it did before the scope existed.
  const anyAccountListed = new Map<string, { listed: boolean; expiresAt: number }>();
  async function listsAnyAccountScope(origin: string): Promise<boolean> {
    const known = anyAccountListed.get(origin);
    if (known && known.expiresAt > Date.now()) return known.listed;
    try {
      const response = await fetchImpl(new URL("/.well-known/openid-configuration", origin), {
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      });
      if (!response.ok) return notListed(origin);
      const meta = (await response.json()) as { scopes_supported?: unknown };
      const listed =
        Array.isArray(meta.scopes_supported) && meta.scopes_supported.includes(ANY_ACCOUNT_SCOPE);
      anyAccountListed.set(origin, { listed, expiresAt: Date.now() + DISCOVERY_TTL_MS });
      return listed;
    } catch (err) {
      log.warn("could not read Rome Cloud's supported scopes", {
        error: err instanceof Error ? err.message : String(err),
      });
      return notListed(origin);
    }
  }

  // Remembered briefly, so a Rome Cloud that is slow or serves no discovery
  // document does not hold up every sign-in.
  function notListed(origin: string): false {
    anyAccountListed.set(origin, { listed: false, expiresAt: Date.now() + DISCOVERY_RETRY_MS });
    return false;
  }

  const visitorProfiles = new VisitorProfilesRepository(deps.db);

  // Ends a visitor's attempt: this Rome's own record decides, and the seat is
  // left alone whichever account came back.
  async function signInVisitor(
    c: Context,
    entry: PendingVisitorLoginDraft,
    identity: CloudIdentity,
    tokens: TokenResponse,
  ) {
    const email = normalizeVisitorEmail(identity.email);
    const favorViewerToken = favorViewerTokenOf(tokens);
    if (!email || !favorViewerToken) {
      return c.redirect(pendingErrorRedirect(entry, "malformed"));
    }
    const avatarUrl = identity.avatarUrl ?? null;
    const admitted = await admitVisitor(deps, visitorProfiles, entry, {
      accountId: identity.accountId,
      email,
      avatarUrl,
    });
    if (!admitted.ok) {
      if (admitted.reason === "forbidden") {
        // The fragment keeps the rejected email out of request URLs and referrers.
        c.header("Cache-Control", "no-store");
        return c.redirect(
          `${dashboardErrorRedirect("forbidden")}#email=${encodeURIComponent(admitted.email)}`,
        );
      }
      return c.redirect(pendingErrorRedirect(entry, admitted.reason));
    }
    issueVisitorSession(c, identity.accountId, email, favorViewerToken, avatarUrl);
    if (entry.scope === "dashboard" && entry.replacesGuardian) {
      // Rome Cloud can send the guardian's own account back through here,
      // and that is no switch: the guardian stays the guardian.
      const seat = await getGuardianAuthState(deps.db);
      if (identity.accountId !== seat.accountId) {
        deleteCookie(c, COOKIE_NAME, {
          path: "/",
          secure: shouldSecureCookie(c.req.raw),
          sameSite: "Lax",
        });
      }
    }
    return c.redirect(entry.next);
  }

  // Ends a member's attempt on the phone with the session a browser would get
  // as a cookie, answered the way `/auth/visitor/native/complete` answers.
  async function nativeMemberSession(
    c: Context,
    entry: PendingVisitorLoginDraft,
    identity: CloudIdentity,
    tokens: TokenResponse,
  ) {
    const email = normalizeVisitorEmail(identity.email);
    const favorViewerToken = favorViewerTokenOf(tokens);
    if (!email || !favorViewerToken) return c.json({ error: "cloud_unavailable" }, 502);
    const avatarUrl = identity.avatarUrl ?? null;
    const admitted = await admitVisitor(deps, visitorProfiles, entry, {
      accountId: identity.accountId,
      email,
      avatarUrl,
    });
    if (!admitted.ok) {
      log.info("native member sign-in refused: not on the dashboard allow-list");
      return c.json({ error: "not_allowed" }, 403);
    }
    const session = createVisitorSessionEnvelope(
      identity.accountId,
      email,
      favorViewerToken,
      avatarUrl,
    );
    return c.json({
      cookie_name: VISITOR_COOKIE_NAME,
      session_token: session.token,
      expires_at: session.expiresAt,
      origin: getInstanceOrigin(),
      role: "visitor",
    });
  }

  function favorViewerTokenOf(tokens: TokenResponse): string | null {
    return typeof tokens.favor_viewer_token === "string" && tokens.favor_viewer_token.trim()
      ? tokens.favor_viewer_token
      : null;
  }

  // Signs in an invited member from the identity this callback already
  // verified, in place of a second trip to Rome Cloud. This callback is bound
  // to the browser that chose the account, so the member's session replaces a
  // guardian session that browser holds. Returns null when Rome Cloud sent
  // nothing to sign the member in with, and the second trip goes on.
  async function signInMember(
    c: Context,
    identity: CloudIdentity,
    tokens: TokenResponse,
    invited: boolean,
  ) {
    const email = normalizeVisitorEmail(identity.email);
    const favorViewerToken = favorViewerTokenOf(tokens);
    if (!email || !favorViewerToken) return null;
    if (invited && !(await redeemInvite(deps, { by: "email" }, email))) {
      return c.redirect(errorRedirect("not_owner"));
    }
    const avatarUrl = identity.avatarUrl ?? null;
    await recordVisitorSignIn(deps, visitorProfiles, {
      accountId: identity.accountId,
      email,
      avatarUrl,
    });
    issueVisitorSession(c, identity.accountId, email, favorViewerToken, avatarUrl);
    deleteCookie(c, COOKIE_NAME, {
      path: "/",
      secure: shouldSecureCookie(c.req.raw),
      sameSite: "Lax",
    });
    log.info("cloud login signed in a member", { accountId: identity.accountId });
    return c.redirect(successRedirect());
  }

  // A signed-in Rome Cloud account that does not own this box, on a sign-in
  // that could not say which account it has. The login UI has one "Continue
  // with Rome Cloud" button, so this owns the fork: when a member is invited,
  // the browser makes a second trip that may name any account, and this Rome's
  // own record decides at the end of it. With no member invited there is
  // nothing to send the browser on to.
  async function notOwnerRedirect(c: Context) {
    if (
      deps.dashboardAccessState.hasCloudEmailAccess() ||
      (await hasPendingEmailInvite(deps.dashboardAccessStore))
    ) {
      // Ends where the guardian's sign-in does, so the page the member was
      // sent to sign in from opens next (useCloudLoginReturn). The person chose
      // this account in this browser, so the member's session replaces a
      // guardian session it holds.
      const authorizeUrl = beginVisitorSignIn(c, {
        scope: "dashboard",
        next: successRedirect(),
        replacesGuardian: true,
      });
      if (authorizeUrl) {
        log.info("cloud login not-owner; starting the member's sign-in");
        return c.redirect(authorizeUrl);
      }
    }
    return c.redirect(errorRedirect("not_owner"));
  }

  interface ExchangeArgs {
    origin: string;
    code: string;
    verifier: string;
    redirectUri: string;
    anyAccount: boolean;
  }

  type TokenExchangeResult = { ok: true; tokens: TokenResponse } | { ok: false; status: number };

  // Back-channel token exchange. Form-encoded per OAuth; returns the
  // parsed JSON body, or null on a non-2xx / unparseable response.
  async function exchangeToken(args: ExchangeArgs): Promise<TokenExchangeResult> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: args.code,
      code_verifier: args.verifier,
      client_id: OAUTH_CLIENT_ID,
      redirect_uri: args.redirectUri,
    });
    // The scope on the authorize URL passes through the browser, where it can
    // be edited. Rome Cloud hands another account's code only to a box that
    // repeats the scope here, over the channel the browser cannot reach.
    if (args.anyAccount) body.set("scope", `openid ${ANY_ACCOUNT_SCOPE}`);
    const response = await fetchImpl(new URL("/oauth2/token", args.origin), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      log.warn("oauth token exchange failed", { status: response.status });
      return { ok: false, status: response.status };
    }
    const tokens = (await response.json().catch(() => null)) as TokenResponse | null;
    return tokens ? { ok: true, tokens } : { ok: false, status: 502 };
  }

  interface CloudIdentity {
    accountId: string;
    email?: string;
    avatarUrl?: string;
    /** The `name` claim, when Rome Cloud sends one. */
    name?: string;
    /** Rome Cloud's word on whether this account owns the hosted instance the
     *  code went to. Null when it says nothing. */
    romeOwner: boolean | null;
  }

  async function verifyCloudIdentity(
    tokens: TokenResponse,
    issuer: string,
    entry: PendingLogin,
  ): Promise<CloudIdentity | null> {
    if (typeof tokens.id_token !== "string") return null;
    try {
      const verified = await verifyIdToken(tokens.id_token, {
        issuer,
        audience: OAUTH_CLIENT_ID,
        nonce: entry.nonce,
        jwksUri: new URL("/oauth2/jwks", issuer).toString(),
        fetch: fetchImpl,
      });
      const name = verified.payload.name;
      return {
        accountId: verified.sub,
        email: verified.email,
        avatarUrl: verified.picture,
        name: typeof name === "string" && name.trim() ? name.trim() : undefined,
        romeOwner:
          typeof verified.payload.rome_owner === "boolean" ? verified.payload.rome_owner : null,
      };
    } catch (err) {
      log.warn("id_token verification failed; failing closed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  // The signup survey from Rome Cloud's whoami, or null. Fail-open: an older
  // Rome Cloud, a slow or failing whoami and an old row with no answers all
  // leave setup as it always was.
  async function readSurvey(): Promise<OnboardingSurvey | null> {
    if (!deps.cloudProfile) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        deps.cloudProfile.get(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), surveyTimeoutMs);
        }),
      ]);
      return outcome?.kind === "ok" ? readOnboardingSurvey(outcome.profile) : null;
    } catch (err) {
      log.warn("could not read the signup survey; using defaults", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // The dashboard snapshot holds the guardian's email, so a seat that gained
  // or changed its email reloads it.
  async function reloadDashboardAccess(): Promise<void> {
    await deps.dashboardAccessState
      .load(deps.db)
      .catch(logStepFailure("dashboard snapshot not reloaded after the seat changed"));
  }

  // On a fresh instance the cloud round trip is the sole account source, so
  // the guardian seat is created from the consenting cloud account, and setup
  // finishes right here: the names the guardian gave Rome Cloud's signup survey,
  // else the display name from the identity assertion and a preset agent
  // identity. Then the Concierge is turned on, and when the survey asked Rome to
  // follow a service, the guardian's request for it goes into the main chat, so
  // the onboarding page is never shown on this path. Returns that chat's path,
  // or null when the Concierge could not be started.
  async function createGuardianSeat(identity: CloudIdentity): Promise<string | null> {
    await createCloudGuardian(deps.db, identity.accountId, identity.email, identity.avatarUrl);
    const survey = await readSurvey();
    const guardianName = survey?.guardianName ?? defaultGuardianName(identity);
    await guardianSeatCreated(memberContext(deps.db), {
      accounts: seatAccounts(identity),
      name: guardianName,
      avatarUrl: identity.avatarUrl ?? undefined,
    }).catch(logStepFailure("guardian not made from the new seat"));
    await reloadDashboardAccess();
    await applySetupDefaults(
      guardianName,
      {
        db: deps.db,
        settingsRepo: deps.settingsRepo,
        reactivateFloating: () => deps.routineEngine.reactivateFloating(),
        renameGuardian: renameGuardianIn(deps.db),
      },
      { agentName: survey?.agentName ?? undefined },
    );
    const background = backgroundNote(survey);
    if (background) writeGuardianBackground(background);
    // Not awaited: the provision can take up to MAIL_REQUEST_TIMEOUT_MS, and
    // the guardian lands in the chat without waiting for it.
    void deps.autoConnectEmail?.();
    try {
      const started = await deps.concierge?.startMainChat(followRequest(survey));
      return started ? MAIN_CHAT_PATH : null;
    } catch (err) {
      log.warn("could not start the Concierge's main chat", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  // The row is created BEFORE the cookie so a session never outruns a backing
  // guardian. A guardian that already exists is simply signed in.
  async function finishSignedIn(c: Context, identity: CloudIdentity) {
    const guardian = await getGuardianAuthState(deps.db);
    if (!guardian.exists) {
      const conciergePath = await createGuardianSeat(identity);
      issueGuardianSession(c, identity.accountId, true);
      deps.loginUsage.recordLogin("rome_cloud");
      log.info("cloud login created the guardian seat and signed in", {
        accountId: identity.accountId,
      });
      return c.redirect(conciergePath ?? SUCCESS_PATH);
    }
    issueGuardianSession(c, identity.accountId, true);
    // A member who switches to the guardian's account leaves no member session behind.
    deleteCookie(c, VISITOR_COOKIE_NAME, {
      path: "/",
      secure: shouldSecureCookie(c.req.raw),
      sameSite: "Lax",
    });
    deps.loginUsage.recordLogin("rome_cloud");
    log.info("cloud login signed in", { accountId: identity.accountId });
    return c.redirect(successRedirect());
  }

  return { routes: app, beginVisitorSignIn };
}
