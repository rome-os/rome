import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { type Location, matchPath, useLocation, useNavigate } from "react-router-dom";
import { MAIN_CHAT_PATH } from "@/lib/chat-session";
import { inPhoneAppWebView, settingsNavigation } from "@/lib/settings-prerender";
import { waitForCancellableSetupStarts } from "@/lib/setup-api";

type Backdrop = Pick<Location, "pathname" | "search" | "hash" | "state" | "key">;
const NATIVE_CLOSE_HASH = "#rome-close-settings";
// Leave time for the host to process the signal within its 500 ms deadline.
const NATIVE_CLOSE_CLEANUP_MS = 400;

function isSettingsPath(pathname: string): boolean {
  return pathname === "/settings" || pathname.startsWith("/settings/");
}

// App's routes that only redirect, and the auth pages AuthGate sends a signed-in
// guardian away from. Rendered behind Settings, their redirect would move the
// real address and close it.
const REDIRECT_ONLY = [
  "/",
  "/login",
  "/onboard",
  "/connect",
  "/callback",
  "/chat/concierge",
  "/activity",
  "/events",
  "/sessions/events",
  "/guide",
  "/apps/inbox/*",
  "/full/apps/inbox/*",
];

function redirectsAway(pathname: string): boolean {
  return REDIRECT_ONLY.some((pattern) => matchPath(pattern, pathname));
}

/**
 * Settings opens as a dialog over the page the guardian came from, so while a
 * `/settings` address is showing, `backdrop` is that page's location for the
 * app's routes to keep rendering. `close` returns to it with its search, hash
 * and state. A fresh load has no such page, and a page that only redirects
 * cannot stand behind, so the main chat stands in. A phone's standalone
 * Settings view keeps that chat unmounted until the guardian closes Settings.
 */
export function useSettingsBackdrop() {
  const location = useLocation();
  const navigate = useNavigate();
  const settingsOpen = isSettingsPath(location.pathname);
  const behind = useRef<Backdrop | null>(null);
  if (!settingsOpen && !redirectsAway(location.pathname)) behind.current = location;
  // Section links drop the query. Keep the flag from the opening address or
  // from the host's request that takes over a prepared document.
  let backdrop: Backdrop = (behind.current ??= {
    pathname: MAIN_CHAT_PATH,
    search: new URLSearchParams(location.search).get("hideSidebar") === "1" ? "?hideSidebar=1" : "",
    hash: "",
    state: null,
    key: "settings-backdrop",
  });
  const synthetic = backdrop.key === "settings-backdrop";
  const requestedHideSidebar = settingsOpen
    ? settingsNavigation(location.state)?.settingsHideSidebar
    : undefined;
  if (synthetic && requestedHideSidebar !== undefined) {
    const search = requestedHideSidebar ? "?hideSidebar=1" : "";
    if (backdrop.search !== search) behind.current = backdrop = { ...backdrop, search };
  }
  const hideBackdrop = settingsOpen && synthetic && inPhoneAppWebView(navigator.userAgent);
  const nativeSettingsView = /\bRomeSettings\/1\b/.test(navigator.userAgent);
  const nativeOwnsDismissal = hideBackdrop && nativeSettingsView;
  const [nativeDismissal, setNativeDismissal] = useState<Location | null>(null);

  useEffect(() => {
    if (!settingsOpen || !nativeSettingsView) return;
    // Start setup cleanup before the host's evaluated script returns.
    const close = () => flushSync(() => setNativeDismissal(location));
    window.addEventListener("rome:host-close-settings", close);
    return () => window.removeEventListener("rome:host-close-settings", close);
  }, [location, nativeSettingsView, settingsOpen]);

  useEffect(() => {
    if (!nativeDismissal || location.key !== nativeDismissal.key) return;
    const { pathname, search, state } = nativeDismissal;
    const acknowledge = () =>
      navigate({ pathname, search, hash: NATIVE_CLOSE_HASH }, { replace: true, state });
    const pending = waitForCancellableSetupStarts();
    if (!pending) {
      acknowledge();
      return;
    }

    let active = true;
    const finish = () => {
      if (!active) return;
      active = false;
      clearTimeout(timeout);
      acknowledge();
    };
    const timeout = setTimeout(finish, NATIVE_CLOSE_CLEANUP_MS);
    void pending.then(finish);
    return () => {
      active = false;
      clearTimeout(timeout);
    };
  }, [location.key, nativeDismissal, navigate]);

  return {
    settingsOpen: settingsOpen && nativeDismissal === null,
    hideBackdrop,
    backdrop: settingsOpen ? backdrop : location,
    close: () => {
      if (nativeOwnsDismissal) {
        // Unmount Settings before signaling the host so its active setups clean up.
        setNativeDismissal(location);
        return;
      }
      const { pathname, search, hash, state } = backdrop;
      navigate({ pathname, search, hash }, { state });
    },
  };
}
