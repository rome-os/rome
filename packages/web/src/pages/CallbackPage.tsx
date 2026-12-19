import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "@/i18n";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Spinner } from "@rome-os/ui/spinner";
import { AuthScreen } from "@/components/auth-screen";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { takeLoginReturn } from "@/lib/login-return";
import { isTerminalSetup, submitSetupReturn } from "@/lib/setup-api";
import { followSetupForEnded } from "@/components/setup/use-setup";
import { installPageAfterConnect } from "@/lib/github-app-install-after-connect";

interface OAuthRedeemPayload {
  nextPath?: string;
  error?: string;
  /** The redeem reached another account and ended the connection. */
  ended?: boolean;
}

/** The connections list — where a return leg lands when it cannot name the
 *  service it belongs to (nothing matched, or an ambiguous delivery). */
const SETTINGS_CONNECTIONS_PATH = "/settings/connections";

/** Where a settings-dashboard OAuth setup lands once its return leg is
 *  delivered: the connection's own detail page, the only surface that renders
 *  `OAuthConnectionSection` and so the only one that re-attaches to the (possibly
 *  still-redeeming) setup and settles it to connected. Falls back to the list
 *  when the connection kind is unknown. */
function connectionPath(connectionKind: string | undefined): string {
  return connectionKind
    ? `${SETTINGS_CONNECTIONS_PATH}/${encodeURIComponent(connectionKind)}`
    : SETTINGS_CONNECTIONS_PATH;
}

/** The outcome of handling one OAuth return leg. `redirect` is where to send the
 *  guardian; `error` is a terminal failure to show instead; `delivered` means the
 *  leg reached its setup from a browser with no dashboard session of its own —
 *  the desktop shell's hand-off to the system browser — so there is nowhere to
 *  send it and the page has to be the ending.
 *
 *  Deliberately NOT `connected`. A resumed setup is typically still `presenting`
 *  while it redeems, and the redeem or the grant commit can still fail —
 *  delivery is the most this browser can honestly report. It cannot wait for
 *  `done` either: `/api/setups/:cid` stays private, so an anonymous browser has
 *  no way to poll for the real outcome. */
type ReturnOutcome =
  /** `ended` when the setup's fix reached another account, so it ended the
   *  connection it fixed and started one to that account. */
  | { redirect: string; ended?: boolean; follow?: string }
  /** A connect of Rome's GitHub App that reaches no installation: GitHub's
   *  page that installs it. `redirect` is the connection's page, where Back
   *  from GitHub returns. */
  | { install: string; redirect: string }
  | { error: string }
  /** A setup this browser owns came back failed while the guardian is signed
   *  in: a connection failed, not a sign-in, so the page says so and leads
   *  back to the connection's page instead of to /login. */
  | { setupFailed: string; redirect: string }
  /** `returnTo` is the connection's page on the origin the connect started
   *  from, when that is not this one. */
  | { delivered: true; returnTo?: string }
  | { cancelled: true }
  /** A setup this browser owns came back failed, and the browser has no
   *  dashboard session — the desktop shell's system browser. The generic error
   *  view offers "Return to sign-in", which is the wrong instruction for someone
   *  who was connecting an account, not signing in. Scoped to a MATCHED setup:
   *  an ambiguous return still cannot tell a connect from a sign-in, so it keeps
   *  the existing handling rather than guessing. */
  | { connectionFailed: string };

const SESSION_PROBE_TIMEOUT_MS = 3000;
/** How long a return the provider already failed waits on its setup lookup. */
const SETUP_RETURN_WAIT_MS = 3000;

/**
 * This browser's identity kind (`guardian`, `visitor`, `anonymous`), or null
 * when it can't tell.
 *
 * Deliberately a bare fetch and NOT the `useAuthState` query. That key is owned
 * by the auth gate — it is the sole fetcher — and is cached with `staleTime:
 * Infinity`, invalidated only by the login and onboard mutations. Seeding it
 * from here would let the SIGN-IN leg, which by definition runs before its own
 * cookie exists, park `needs-signin` in the cache; the gate would then reuse
 * that stale answer after the redeem and bounce the user back to /login on a
 * successful sign-in.
 */
async function sessionKind(signal?: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch("/api/auth/me", { credentials: "same-origin", signal });
    if (!response.ok) return null;
    const identity = (await response.json()) as { kind?: string };
    return identity.kind ?? null;
  } catch {
    return null;
  }
}

/** An abort after `ms`, on the page's own clock so tests can step it. */
function timeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
  return controller.signal;
}

/** Where a matched setup lands. A `visitor` is as much a dashboard session as a
 *  `guardian`. Can't tell counts as signed in: keep the navigation this flow
 *  has always done. No time limit: a slow answer that turns out anonymous must
 *  not navigate a sessionless browser into the dashboard. */
async function hasDashboardSession(): Promise<boolean> {
  const kind = await sessionKind();
  return kind === null || kind !== "anonymous";
}

/** For a matched setup that failed: the failure is known, so the check is
 *  time-limited, and can't tell shows it with no link into the dashboard. */
async function knownDashboardSession(): Promise<boolean> {
  const kind = await sessionKind(timeoutSignal(SESSION_PROBE_TIMEOUT_MS));
  return kind !== null && kind !== "anonymous";
}

/** For a failure no setup claimed: only a guardian connects accounts, so only a
 *  guardian's failure reads as a connection; a visitor's is a sign-in. Time-
 *  limited, and can't tell counts as a sign-in. */
async function hasGuardianSession(): Promise<boolean> {
  return (await sessionKind(timeoutSignal(SESSION_PROBE_TIMEOUT_MS))) === "guardian";
}

// Dedup by `(state, handoff, providerError)` so React's double-invoked effects
// deliver each single-use return leg ONCE. An entry is pruned only on
// rejection; a resolved entry is retained for the page's lifetime
// (deliberate — the dedup must hold for repeat effect runs). `state` is
// single-use and the callback page is short-lived (it navigates away on
// success), so the map holds at most a handful of entries and never grows
// unbounded.
/** One return leg in flight: `lookup` settles once the setup lookup answers,
 *  `outcome` once the whole leg is handled. */
type ReturnRun = { lookup: Promise<unknown>; outcome: Promise<ReturnOutcome> };
const returnHandlers = new Map<string, ReturnRun>();

/**
 * Handle a single OAuth return leg, deduped per `(state, handoff)` so React's
 * double-invoked effects (and any accidental double delivery) resume the setup
 * ONCE.
 *
 * Two features land on this one callback, and the URL can't tell them apart, so
 * the connection-setup path is tried first:
 *  - CONNECT a provider — a connection setup (the layer that unifies channels +
 *    connectors). A live setup is suspended at the redirect awaiting this
 *    `state`; delivering the leg to it resumes the coroutine, which redeems via
 *    the OAuth primitive and grants. This is the #1611 path.
 *  - SIGN IN with the provider — authentication (guardian → Rome Cloud account),
 *    NOT a connection. No setup is waiting, so this falls through to
 *    `/oauth/redeem`, which redeems the SAME OAuth primitive and also
 *    issues the guardian session. It also catches a connect whose in-memory
 *    setup was lost to a restart. `/oauth/redeem` persists as the sign-in entry,
 *    not as debt — sign-in is simply outside the connections concept.
 */
function handleOAuthReturnOnce(
  handoff: string,
  state: string,
  providerError: string | null,
  fallbackError: string,
): ReturnRun {
  const key = `${state}:${handoff}:${providerError ?? ""}`;
  const existing = returnHandlers.get(key);
  if (existing) return existing;

  // Deliver the leg (or the broker error) to a suspended setup, if any.
  const lookup = submitSetupReturn({
    state,
    ...(handoff ? { handoff } : {}),
    ...(providerError ? { error: providerError } : {}),
  });
  const outcome = (async (): Promise<ReturnOutcome> => {
    const returned = await lookup;
    if (returned.matched) {
      // Cancellation still owns its redirect state. Stop here so a late browser
      // return cannot fall through to the sign-in redeem and import a credential
      // after the guardian explicitly cancelled the connection in Rome.
      if (returned.state?.status === "cancelled") return { cancelled: true };
      if (returned.state?.status === "failed") {
        // A provider's code is said in the reader's language: a declined
        // consent as a decision they can undo by connecting again, any other
        // code as a connection that did not finish (the server only wraps the
        // raw code). A failure the provider did not report is the server's
        // sentence and shows as it is.
        const reason =
          providerError === "access_denied"
            ? "consent_declined"
            : providerError
              ? "connection_unfinished"
              : returned.state.reason || fallbackError;
        if (!(await knownDashboardSession())) return { connectionFailed: reason };
        return { setupFailed: reason, redirect: connectionPath(returned.connectionKind) };
      }
      // Only a MATCHED setup asks. The sign-in leg below must not probe
      // identity: it runs before its own session exists, so the answer would be
      // both wrong and useless there.
      if (!(await hasDashboardSession())) {
        const origin = returned.returnOrigin;
        return origin && origin !== window.location.origin
          ? { delivered: true, returnTo: `${origin}${connectionPath(returned.connectionKind)}` }
          : { delivered: true };
      }
      // The setup consumed the leg and is finishing the redeem; the connection's
      // detail page re-attaches and settles it.
      const ended = returned.state?.status === "done" && Boolean(returned.state.grant?.ended);
      // A setup still redeeming can end the connection after this page has
      // gone, and the detail page may never see it, so it is followed here.
      const follow =
        returned.cid && returned.state && !isTerminalSetup(returned.state)
          ? returned.cid
          : undefined;
      const redirect = connectionPath(returned.connectionKind);
      // Rome's GitHub App reaches only the repositories it is installed on. A
      // connect that reaches none goes on to install it from this page, so the
      // connection's card does not show and then leave.
      if (returned.connectionKind === "github_app" && !ended) {
        const next = await installPageAfterConnect(returned.cid, returned.state);
        if (next && "install" in next) return { install: next.install, redirect };
        // The card lists only setups still running, so a redeem that failed
        // while this page waited is shown here, like one that failed at once.
        if (next && "failed" in next)
          return { setupFailed: next.failed || fallbackError, redirect };
      }
      return {
        redirect,
        ...(ended ? { ended } : {}),
        ...(follow ? { follow } : {}),
      };
    }

    // A broker error (denied consent) means no connection could have succeeded —
    // show it rather than routing anywhere.
    if (providerError) return { error: providerError };

    // Ambiguous (network / 5xx): the return MAY have reached the server and
    // consumed the handoff (the setup could have connected), so falling back to
    // the redeem would dead-end on an already-consumed attempt. Send the guardian
    // to the connections list to see the real state instead — an ambiguous
    // delivery carries no service to address.
    if (returned.ambiguous) return { redirect: connectionPath(returned.connectionKind) };

    // Definitive no-match — the sign-in / lost-session fallback.
    if (!handoff) return { error: fallbackError };
    const payload = await redeemOAuthHandoff(handoff, state, fallbackError);
    // The server names "/" for a plain sign-in; the page the guardian was
    // sent to /login from wins over it. /onboard and connection pages stand.
    const nextPath = payload?.nextPath || "/";
    return {
      redirect: nextPath === "/" ? takeLoginReturn() : nextPath,
      ...(payload?.ended ? { ended: true } : {}),
    };
  })().catch((error) => {
    returnHandlers.delete(key);
    throw error;
  });

  const run = { lookup, outcome };
  returnHandlers.set(key, run);
  return run;
}

async function redeemOAuthHandoff(
  handoff: string,
  state: string,
  fallbackError: string,
): Promise<OAuthRedeemPayload> {
  const response = await fetch("/api/oauth/redeem", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
    credentials: "include",
    body: JSON.stringify({ handoff, state }),
  });
  const payload = (await response.json().catch(() => null)) as OAuthRedeemPayload | null;
  if (!response.ok) {
    throw new Error(payload?.error || fallbackError);
  }
  return payload ?? {};
}

export default function CallbackPage() {
  const { t } = useTranslation("auth");
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const handoff = searchParams.get("handoff");
  const state = searchParams.get("state");
  const providerError = searchParams.get("error");
  const [error, setError] = useState<string | null>(null);
  const [setupCancelled, setSetupCancelled] = useState(false);
  // A failed connection reported to a browser with no dashboard session: the
  // reason to show, with no login link under it.
  const [connectionFailed, setConnectionFailed] = useState<string | null>(null);
  // A failed connection for a signed-in guardian: the reason and the
  // connection's page to go back to.
  const [setupFailed, setSetupFailed] = useState<{ reason: string; redirect: string } | null>(null);
  // The leg reached its setup from a browser with no dashboard session — the
  // system browser the desktop shell handed off to. There is nowhere to
  // navigate it, so the page has to be the ending.
  const [delivered, setDelivered] = useState(false);
  // Whether the browser that hit a failure already has a session: then the
  // failed attempt was a connection, not a sign-in.
  const [errorSignedIn, setErrorSignedIn] = useState<boolean | null>(null);
  useEffect(() => {
    if (error === null) return;
    let stale = false;
    void hasGuardianSession().then((signedIn) => {
      if (!stale) setErrorSignedIn(signedIn);
    });
    return () => {
      stale = true;
    };
  }, [error]);

  useEffect(() => {
    // The `state` is the return-leg correlation for BOTH features (connect-setup
    // resume and sign-in redeem); a broker error with no state has nothing to
    // correlate.
    if (!state) {
      setError(providerError || "missing_state");
      return;
    }
    // A clean (non-error) leg still needs the handoff for the sign-in redeem;
    // a setup resume can proceed on state alone.
    if (!handoff && !providerError) {
      setError("missing_handoff");
      return;
    }

    const handoffCode = handoff ?? "";
    const oauthState = state;
    const brokerError = providerError;
    const fallbackError = "redeem_failed";
    let cancelled = false;
    // The provider already said it failed. If the setup lookup hangs, say so
    // rather than wait on it; once the lookup answers, the leg decides.
    const showProviderError = brokerError
      ? setTimeout(() => {
          if (!cancelled) setError(brokerError);
        }, SETUP_RETURN_WAIT_MS)
      : undefined;

    async function finish() {
      try {
        const run = handleOAuthReturnOnce(handoffCode, oauthState, brokerError, fallbackError);
        void run.lookup.then(() => clearTimeout(showProviderError));
        const outcome = await run.outcome;
        if (cancelled) return;
        if ("error" in outcome) {
          setError(outcome.error);
          return;
        }
        if ("delivered" in outcome) {
          // The connect started on another origin (127.0.0.1, a LAN address):
          // load the connection's page there, which re-attaches to the setup
          // and shows it connected, as a dashboard session here would.
          // Navigating rather than closing: this may be the guardian's own Rome
          // tab, sent away by the connection page's Connect.
          if (outcome.returnTo) {
            window.location.replace(outcome.returnTo);
            return;
          }
          // Nowhere to go: the Mac app's system-browser tab.
          setDelivered(true);
          return;
        }
        if ("cancelled" in outcome) {
          setSetupCancelled(true);
          return;
        }
        if ("connectionFailed" in outcome) {
          setConnectionFailed(outcome.connectionFailed);
          return;
        }
        if ("setupFailed" in outcome) {
          setSetupFailed({ reason: outcome.setupFailed, redirect: outcome.redirect });
          return;
        }
        if ("install" in outcome) {
          // Back from GitHub lands on the connection's page, not on this
          // callback, whose single-use return leg is spent.
          window.history.replaceState(window.history.state, "", outcome.redirect);
          // A browser can restore this page from its back/forward cache, still
          // showing the callback at the card's address; load the card instead.
          window.addEventListener(
            "pageshow",
            (event) => {
              if (event.persisted) window.location.reload();
            },
            { once: true },
          );
          window.location.assign(outcome.install);
          return;
        }
        // The detail page cannot re-attach to a finished setup, so the
        // callback tells the guardian a fix ended the connection it fixed.
        // The singleton, not the hook's: the hook hands back a new wrapper on
        // each language change, and a dependency on it would replay this
        // single-use return leg.
        const endedNotice = i18n.t("connections.accounts.endedAnother", { ns: "settings" });
        if (outcome.ended) toast(endedNotice);
        navigate(outcome.redirect, { replace: true });
        if (outcome.follow) void followSetupForEnded(outcome.follow, endedNotice);
      } catch (returnError) {
        if (cancelled) return;
        setError(returnError instanceof Error ? returnError.message : fallbackError);
      } finally {
        clearTimeout(showProviderError);
      }
    }

    finish();

    return () => {
      cancelled = true;
      clearTimeout(showProviderError);
    };
  }, [handoff, state, providerError, navigate]);

  // A code is said in the reader's language; a server's own sentence shows as
  // sent. On a "Connection failed" page (`connection`) a code with no sentence
  // of its own reads as a connection that did not finish, not a sign-in.
  function readable(reason: string, connection = false) {
    if (reason === "invalid_grant") return t("callback.errorInvalidGrant");
    if (reason === "access_denied")
      return t(connection ? "callback.errorConsentDeclined" : "callback.errorAccessDenied");
    if (reason === "consent_declined") return t("callback.errorConsentDeclined");
    if (reason === "connection_unfinished") return t("callback.errorConnectionUnfinished");
    // Any other code (redeem_failed, server_error, oauth2_error, …) means
    // nothing to the reader. A code is an ASCII token; a description is not.
    if (/^[A-Za-z0-9_.-]*$/.test(reason))
      return t(connection ? "callback.errorConnectionUnfinished" : "callback.errorRedeemFailed");
    return reason;
  }

  if (connectionFailed) {
    return (
      <AuthScreen title={t("callback.connectionFailedTitle")}>
        <p
          role="alert"
          className="self-stretch break-words text-center text-aux [text-wrap:pretty] text-destructive-fg"
        >
          {readable(connectionFailed, true)}
        </p>
        <p className="mt-2 self-stretch text-center text-ui [text-wrap:pretty] text-muted-foreground">
          {t("callback.connectionFailedBody")}
        </p>
      </AuthScreen>
    );
  }

  if (setupFailed) {
    return (
      <AuthScreen title={t("callback.connectionFailedTitle")}>
        <p
          role="alert"
          className="mb-6 self-stretch break-words text-center text-aux [text-wrap:pretty] text-destructive-fg"
        >
          {readable(setupFailed.reason, true)}
        </p>
        <Button asChild size="lg" className="w-full">
          <a href={setupFailed.redirect}>{t("callback.backToConnection")}</a>
        </Button>
      </AuthScreen>
    );
  }

  if (setupCancelled || delivered) {
    return (
      <AuthScreen
        title={setupCancelled ? t("callback.cancelledTitle") : t("callback.deliveredTitle")}
      >
        <p
          role="status"
          className="self-stretch text-center text-ui [text-wrap:pretty] text-muted-foreground"
        >
          {setupCancelled ? t("callback.cancelledBody") : t("callback.deliveredBody")}
        </p>
      </AuthScreen>
    );
  }

  if (error !== null && errorSignedIn === null) {
    return (
      <AuthScreen title={t("callback.title")}>
        <Spinner label={t("callback.title")} />
      </AuthScreen>
    );
  }

  // A failure no setup claimed: a signed-in guardian was connecting an
  // account (a chat card, an install prompt), not signing in, so the page
  // says so and leads back to Rome instead of to /login.
  if (error !== null && errorSignedIn) {
    return (
      <AuthScreen title={t("callback.connectionFailedTitle")}>
        <p
          role="alert"
          className="mb-6 self-stretch break-words text-center text-aux [text-wrap:pretty] text-destructive-fg"
        >
          {readable(error || "redeem_failed", true)}
        </p>
        <Button asChild size="lg" className="w-full">
          <a href="/">{t("callback.backToRome")}</a>
        </Button>
      </AuthScreen>
    );
  }

  if (error !== null) {
    return (
      <AuthScreen title={t("callback.failedTitle")}>
        <p
          role="alert"
          className="mb-6 self-stretch break-words text-center text-aux [text-wrap:pretty] text-destructive-fg"
        >
          {readable(error || "redeem_failed")}
        </p>
        <Button asChild size="lg" className="w-full">
          <a href="/login">{t("callback.returnToLogin")}</a>
        </Button>
      </AuthScreen>
    );
  }

  return (
    <AuthScreen title={t("callback.title")}>
      <Spinner label={t("callback.title")} />
    </AuthScreen>
  );
}
