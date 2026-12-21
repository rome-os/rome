import { useQuery } from "@tanstack/react-query";
import { useEffect, type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { appManifestReadQuery } from "../lib/app-manifest-read";
import { getRoutedAppId, getRoutedAppPath, resolveAuthRouting } from "../lib/auth-routing";
import { BACKEND_RETRY_INTERVAL_MS, hasSession, useAuthState } from "../lib/auth-state";
import { reportDetectedTimezoneOnce } from "../lib/guardian-timezone";
import { rememberLoginReturn } from "../lib/login-return";
import { useSettingsPrerender } from "../lib/settings-prerender";
import { BackendUnreachableScreen } from "../components/backend-unreachable";

export function AuthGate({ children }: { children: ReactNode }) {
  const location = useLocation();

  // The single subscription to the bootstrap auth state (the gate is its sole
  // fetcher). Independent of pathname: it refetches on mount, on explicit
  // invalidation by login/logout/onboard mutations, and on a polling interval
  // only while the backend is unreachable.
  const state = useAuthState();
  const prerendering = useSettingsPrerender();

  // A signed-in, onboarded guardian reports the browser timezone once per page
  // load. The server adopts it only while no zone is stored.
  const ready = state.bootstrap?.phase === "ready";
  useEffect(() => {
    if (ready && !prerendering) void reportDetectedTimezoneOnce();
  }, [ready, prerendering]);

  // Whether a routed app is public, from its manifest. The app's full page
  // asks for the same manifest and shares this read (appManifestReadQuery).
  const routeAppId = getRoutedAppId(location.pathname);
  const probe = useQuery({
    ...appManifestReadQuery(
      routeAppId ?? "",
      location.pathname.startsWith("/full/apps/") ? "full" : "embedded",
      getRoutedAppPath(location.pathname),
    ),
    enabled: routeAppId !== null,
  });
  const probeReady = !probe.isPending;
  const isPublicApp =
    probe.data?.ok === true &&
    (probe.data.body as { isPublic?: unknown } | null)?.isPublic === true;

  if (!state.ready || (prerendering && !ready)) {
    return null;
  }

  if (!state.backendReachable || !state.bootstrap) {
    return <BackendUnreachableScreen retryIntervalMs={BACKEND_RETRY_INTERVAL_MS} />;
  }

  if (routeAppId && !probeReady && !hasSession(state.bootstrap)) {
    return null;
  }
  if (routeAppId && isPublicApp) {
    // A visitor gets the app standalone. The embedded route sits in the
    // guardian's shell, whose sidebar means nothing to them, and a guardian
    // copying the address bar shares that route.
    if (!hasSession(state.bootstrap) && location.pathname.startsWith("/apps/")) {
      return (
        <Navigate to={`/full${location.pathname}${location.search}${location.hash}`} replace />
      );
    }
    return <>{children}</>;
  }

  const decision = resolveAuthRouting({
    pathname: location.pathname,
    phase: state.bootstrap.phase,
  });

  if (decision.action === "redirect" && decision.location !== location.pathname) {
    // Sign-in sends the guardian back here (LoginPage, CallbackPage).
    if (decision.location === "/login") {
      rememberLoginReturn(`${location.pathname}${location.search}`);
    }
    return <Navigate to={decision.location} replace />;
  }

  return <>{children}</>;
}
