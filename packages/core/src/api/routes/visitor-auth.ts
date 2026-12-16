import { randomBytes } from "node:crypto";
import { createPkce } from "@rome-os/libs/pkce";
import { hostname } from "node:os";
import { deleteCookie } from "hono/cookie";
import { Hono, type Context } from "hono";
import {
  VISITOR_COOKIE_NAME,
  createVisitorSessionEnvelope,
  shouldSecureCookie,
} from "../../access/auth.js";
import { normalizeVisitorEmail } from "../../access/visitor-email.js";
import { isValidAppId } from "../../apps/packaging/app-id.js";
import { getInstanceOrigin, getRomeCloudOrigin } from "../../instance/rome-cloud-origin.js";
import { createLogger } from "../../logger.js";
import { VisitorProfilesRepository } from "../../access/visitor-profiles.js";
import { logStepFailure, memberContext, memberSignedIn } from "../../access/application/members.js";
import {
  invitePath,
  isInviteToken,
  pendingEmailInvite,
  redeemInvite,
  tokenMatches,
} from "../../access/team-invites.js";
import type { ApiDeps } from "../deps.js";

const log = createLogger("api:visitor-auth");

// The address the phone's request names. Rome Cloud issues the phone's code
// for this address only, and no route answers there: a browser's sign-in ends
// at the callback the guardian's does.
const NATIVE_REDIRECT_PATH = "/api/auth/visitor/callback";
const PENDING_TTL_MS = 10 * 60_000;

// The phone's attempt, which finishes at `/auth/visitor/native/complete`.
type PendingVisitorLogin = PendingVisitorLoginDraft & {
  verifier: string;
  expiresAt: number;
};

// `join` is a sign-in through an invite link: the account joins the team
// unless it is on it already.
export type PendingVisitorLoginDraft =
  | { scope: "app"; appId: string; next: string }
  | { scope: "dashboard"; next: string; replacesGuardian?: boolean }
  | { scope: "join"; token: string; next: string };

interface AccountSessionResponse {
  accountId?: unknown;
  email?: unknown;
  avatarUrl?: unknown;
  favorViewerToken?: unknown;
}

export interface VisitorAuthSeams {
  fetchImpl?: typeof fetch;
  /** Starts a browser's attempt on the sign-in the guardian uses. Answers null
   *  when this Rome has no Rome Cloud to ask. */
  beginVisitorSignIn: (c: Context, entry: PendingVisitorLoginDraft) => string | null;
}

const pending = new Map<string, PendingVisitorLogin>();

function sweepExpired(now: number): void {
  for (const [state, entry] of pending) {
    if (entry.expiresAt <= now) pending.delete(state);
  }
}

function errorRedirect(appId: string, reason: string): string {
  return `/full/apps/${encodeURIComponent(appId)}?visitor=error&reason=${encodeURIComponent(reason)}`;
}

export function dashboardErrorRedirect(reason: string): string {
  return `/login?visitor=error&reason=${encodeURIComponent(reason)}`;
}

/** Where a failed attempt lands: the page that started it, with the reason. */
export function pendingErrorRedirect(entry: PendingVisitorLoginDraft, reason: string): string {
  if (entry.scope === "app") return errorRedirect(entry.appId, reason);
  if (entry.scope === "join") {
    return `${invitePath(entry.token)}?visitor=error&reason=${encodeURIComponent(reason)}`;
  }
  return dashboardErrorRedirect(reason);
}

function fallbackNext(appId: string): string {
  return `/full/apps/${encodeURIComponent(appId)}`;
}

function normalizeAppScopedNext(raw: unknown, appId: string): string {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.startsWith("//")) {
    return fallbackNext(appId);
  }

  try {
    const url = new URL(raw, "https://rome.local");
    const match = url.pathname.match(/^\/(?:full\/)?apps\/([^/]+)(?:\/|$)/);
    if (!match) return fallbackNext(appId);
    const routedAppId = decodeURIComponent(match[1]);
    if (routedAppId !== appId) return fallbackNext(appId);
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return fallbackNext(appId);
  }
}

function normalizeDashboardNext(raw: unknown): string {
  if (typeof raw !== "string" || !raw.startsWith("/") || raw.startsWith("//")) {
    return "/";
  }

  try {
    const url = new URL(raw, "https://rome.local");
    if (url.pathname.startsWith("/api/")) return "/";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/";
  }
}

function exchangeBody(code: string, verifier: string): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier }),
    signal: AbortSignal.timeout(30_000),
  };
}

interface VisitorAuthorizationRequest {
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: "S256";
  state: string;
  instance_name: string;
  intent: "signin";
}

// Mint PKCE + state, register the phone's pending attempt, and return the
// parameters of the Rome Cloud `/instance/authorize` request for it. Returns
// null when no Rome Cloud origin is configured.
function registerNativeAttempt(
  entry: PendingVisitorLoginDraft,
): { request: VisitorAuthorizationRequest; expiresAt: number } | null {
  if (!getRomeCloudOrigin()) return null;

  const now = Date.now();
  sweepExpired(now);
  const pkce = createPkce();
  const state = randomBytes(16).toString("base64url");
  const expiresAt = now + PENDING_TTL_MS;
  pending.set(state, { ...entry, verifier: pkce.verifier, expiresAt });

  return {
    expiresAt,
    request: {
      redirect_uri: new URL(NATIVE_REDIRECT_PATH, getInstanceOrigin()).toString(),
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      state,
      instance_name: hostname(),
      intent: "signin",
    },
  };
}

export type VisitorAdmission =
  | { ok: true }
  | { ok: false; reason: "forbidden"; email: string }
  | { ok: false; reason: "invite" };

/** Whether the account may finish the attempt it came back from, checked
 *  against this Rome's own record. An admitted sign-in is recorded. */
export async function admitVisitor(
  deps: ApiDeps,
  visitorProfiles: VisitorProfilesRepository,
  entry: PendingVisitorLoginDraft,
  who: { accountId: string; email: string; avatarUrl: string | null },
): Promise<VisitorAdmission> {
  const { email } = who;
  if (entry.scope === "dashboard" && !deps.dashboardAccessState.isCloudEmailAllowed(email)) {
    const invite = await pendingEmailInvite(deps.dashboardAccessStore, email);
    if (!invite || !(await redeemInvite(deps, invite.token, email))) {
      return { ok: false, reason: "forbidden", email };
    }
  }
  // Someone already on the team signs in and leaves the link working.
  if (
    entry.scope === "join" &&
    !deps.dashboardAccessState.isCloudEmailAllowed(email) &&
    !(await redeemInvite(deps, entry.token, email))
  ) {
    return { ok: false, reason: "invite" };
  }
  await recordVisitorSignIn(deps, visitorProfiles, who);
  return { ok: true };
}

/** What every sign-in of a Rome Cloud account that is not the guardian leaves
 *  behind: the profile, the account on the list, and the member's avatar. */
export async function recordVisitorSignIn(
  deps: ApiDeps,
  visitorProfiles: VisitorProfilesRepository,
  { accountId, email, avatarUrl }: { accountId: string; email: string; avatarUrl: string | null },
): Promise<void> {
  // Any visitor may also be on the dashboard list, so every sign-in keeps
  // the profile. Chat shows it beside their messages, and it names a member's
  // messages on a platform as theirs. A failed write never fails the sign-in,
  // and the next one writes it again.
  await visitorProfiles.record(accountId, { email, avatarUrl }).catch((err: unknown) => {
    log.warn("visitor profile write failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  // A listed email signing in with an account it has not used here may come
  // from an account made after the last sync, or made again after a delete,
  // which Rome Cloud could not match then. Resend the list once so it can
  // list this instance to that account. A failed record costs only that.
  const newAccount = await deps.dashboardAccessStore
    .recordVisitorSignIn(email, accountId)
    .catch((err: unknown) => {
      log.warn("visitor sign-in record failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    });
  if (newAccount) deps.visitorAllowListSync.requestResend();
  // The person behind the email, the guardian or a member, takes the avatar;
  // a visitor off the dashboard list stays without a person.
  await memberSignedIn(memberContext(deps.db), { email, avatarUrl }).catch(
    logStepFailure("visitor sign-in not recorded on their member"),
  );
}

export function visitorAuthRoutes(deps: ApiDeps, seams: VisitorAuthSeams): Hono {
  const app = new Hono();
  const fetchImpl = seams.fetchImpl ?? globalThis.fetch;
  const visitorProfiles = new VisitorProfilesRepository(deps.db);

  type Redeemed =
    | {
        ok: true;
        accountId: string;
        email: string;
        avatarUrl: string | null;
        favorViewerToken: string;
      }
    | { ok: false; reason: "exchange"; status: number }
    | { ok: false; reason: "malformed" }
    | { ok: false; reason: "forbidden"; email: string }
    | { ok: false; reason: "invite" };

  // Redeems the phone's code: the Rome Cloud exchange, the checks on what it
  // returns, the dashboard allow-list re-check, and the profile write. A
  // network throw propagates.
  async function redeemVisitorCode(
    origin: string,
    code: string,
    entry: PendingVisitorLogin,
  ): Promise<Redeemed> {
    const response = await fetchImpl(
      new URL("/api/account/session", origin),
      exchangeBody(code, entry.verifier),
    );
    if (!response.ok) {
      log.warn("visitor account session exchange failed", { status: response.status });
      return { ok: false, reason: "exchange", status: response.status };
    }

    const data = (await response.json().catch(() => null)) as AccountSessionResponse | null;
    const accountId = typeof data?.accountId === "string" ? data.accountId : null;
    const email = normalizeVisitorEmail(data?.email);
    const favorViewerToken =
      typeof data?.favorViewerToken === "string" && data.favorViewerToken.trim()
        ? data.favorViewerToken
        : null;
    const avatarUrl =
      typeof data?.avatarUrl === "string" && data.avatarUrl.trim() ? data.avatarUrl.trim() : null;
    if (!accountId || !email || !favorViewerToken) {
      return { ok: false, reason: "malformed" };
    }

    const admitted = await admitVisitor(deps, visitorProfiles, entry, {
      accountId,
      email,
      avatarUrl,
    });
    if (!admitted.ok) return admitted;
    return { ok: true, accountId, email, avatarUrl, favorViewerToken };
  }

  async function workingInvite(token: string) {
    const invites = await deps.dashboardAccessStore.invites(Date.now());
    return invites.find((invite) => tokenMatches(invite, token)) ?? null;
  }

  // Whether an invite link still works, and who made it. The join page asks
  // before it offers to sign in.
  app.get("/auth/visitor/invites/:token", async (c) => {
    c.header("Cache-Control", "no-store");
    const token = c.req.param("token");
    const invite = isInviteToken(token) ? await workingInvite(token) : null;
    if (!invite) return c.json({ error: "invite_invalid" }, 404);
    return c.json({
      inviter: invite.inviter,
      expiresAt: new Date(invite.expiresAt).toISOString(),
    });
  });

  app.post("/auth/visitor/start", async (c) => {
    const body = await c.req
      .json<{ appId?: unknown; next?: unknown; scope?: unknown; token?: unknown }>()
      .catch(() => null);
    const scope = body?.scope === "dashboard" || body?.scope === "join" ? body.scope : "app";

    let pendingEntry: PendingVisitorLoginDraft;
    if (scope === "join") {
      // A used, ended or expired link is refused here, before Rome Cloud is asked.
      const token = body?.token;
      if (!isInviteToken(token) || !(await workingInvite(token))) {
        return c.json({ error: "invite_invalid" }, 404);
      }
      pendingEntry = { scope: "join", token, next: "/" };
    } else if (scope === "dashboard") {
      if (
        !deps.dashboardAccessState.hasSignInEmails() &&
        !(await pendingEmailInvite(deps.dashboardAccessStore))
      ) {
        return c.json({ error: "dashboard_not_cloud_email_restricted" }, 404);
      }
      pendingEntry = {
        scope: "dashboard",
        next: normalizeDashboardNext(body?.next),
      };
    } else {
      const appId = typeof body?.appId === "string" ? body.appId.trim() : "";
      if (!isValidAppId(appId)) {
        return c.json({ error: "invalid_app_id" }, 400);
      }
      // Visitor sign-in is available on any publicly reachable app surface:
      // cloud-email apps need it to gate entry, and link-public apps need it
      // so features that require a verified Rome Cloud visitor — favor
      // request actions in particular — can establish a visitor
      // session. Without this, `ctx.favors.requestAction` on a public app
      // always fails with `visitor_auth_required` because no flow ever sets
      // the visitor cookie on the instance origin.
      const permission = deps.permissions.get(appId);
      if (!permission.anyoneWithLink && permission.listedEmails.size === 0) {
        return c.json({ error: "app_not_publicly_accessible" }, 404);
      }
      pendingEntry = {
        scope: "app",
        appId,
        next: normalizeAppScopedNext(body?.next, appId),
      };
    }

    const authorizeUrl = seams.beginVisitorSignIn(c, pendingEntry);
    if (!authorizeUrl) {
      return c.json({ error: "pantheon_origin_unconfigured" }, 503);
    }

    return c.json({ authorizeUrl });
  });

  // Visitor-only sign-out: clears the visitor cookie and nothing else. An app
  // surface must never be able to end the guardian's dashboard session — that
  // is `/auth/logout`, which clears both cookies and belongs to the dashboard.
  app.post("/auth/visitor/logout", (c) => {
    deleteCookie(c, VISITOR_COOKIE_NAME, {
      path: "/",
      secure: shouldSecureCookie(c.req.raw),
      sameSite: "Lax",
    });
    return c.json({ success: true });
  });

  // The phone's dashboard admin sign-in. It asks for a PKCE-bound request,
  // has Rome Cloud issue the code for it, and brings the code back to
  // `/auth/visitor/native/complete`.
  app.post("/auth/visitor/native/start", async (c) => {
    c.header("Cache-Control", "no-store");
    if (
      !deps.dashboardAccessState.hasSignInEmails() &&
      !(await pendingEmailInvite(deps.dashboardAccessStore))
    ) {
      return c.json({ error: "dashboard_not_cloud_email_restricted" }, 404);
    }
    const attempt = registerNativeAttempt({ scope: "dashboard", next: "/" });
    if (!attempt) {
      return c.json({ error: "pantheon_origin_unconfigured" }, 503);
    }
    return c.json({
      visitor_authorization_request: attempt.request,
      origin: getInstanceOrigin(),
      expires_at: new Date(attempt.expiresAt).toISOString(),
    });
  });

  // Redeems the phone's code and returns the visitor session as JSON, with no
  // cookie set.
  app.post("/auth/visitor/native/complete", async (c) => {
    c.header("Cache-Control", "no-store");
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const state = typeof body?.state === "string" ? body.state : null;
    const code = typeof body?.code === "string" ? body.code : null;
    const entry = state ? pending.get(state) : undefined;
    if (!state || !entry) {
      return c.json({ error: "invalid_state" }, 400);
    }
    pending.delete(state);
    if (entry.expiresAt <= Date.now()) {
      return c.json({ error: "invalid_state" }, 400);
    }
    if (!code) {
      return c.json({ error: "invalid_grant" }, 400);
    }
    const origin = getRomeCloudOrigin();
    if (!origin) {
      return c.json({ error: "cloud_unavailable" }, 503);
    }

    try {
      const redeemed = await redeemVisitorCode(origin, code, entry);
      if (!redeemed.ok) {
        switch (redeemed.reason) {
          case "forbidden":
          case "invite":
            log.info("native visitor sign-in refused: not on the dashboard allow-list");
            return c.json({ error: "not_allowed" }, 403);
          case "malformed":
            return c.json({ error: "cloud_unavailable" }, 502);
          case "exchange":
            return redeemed.status >= 400 && redeemed.status < 500
              ? c.json({ error: "invalid_grant" }, 400)
              : c.json({ error: "cloud_unavailable" }, 503);
        }
      }
      const session = createVisitorSessionEnvelope(
        redeemed.accountId,
        redeemed.email,
        redeemed.favorViewerToken,
        redeemed.avatarUrl,
      );
      log.info("native visitor signed in", { accountId: redeemed.accountId });
      return c.json({
        cookie_name: VISITOR_COOKIE_NAME,
        session_token: session.token,
        expires_at: session.expiresAt,
        origin: getInstanceOrigin(),
        role: "visitor",
      });
    } catch (err) {
      log.warn("native visitor login errored", {
        error: err instanceof Error ? err.message : String(err),
      });
      return c.json({ error: "cloud_unavailable" }, 503);
    }
  });

  return app;
}
