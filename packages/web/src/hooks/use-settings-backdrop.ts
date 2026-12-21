import { useRef } from "react";
import { type Location, matchPath, useLocation, useNavigate } from "react-router-dom";
import { MAIN_CHAT_PATH } from "@/lib/chat-session";
import { inPhoneAppWebView, settingsNavigation } from "@/lib/settings-prerender";

type Backdrop = Pick<Location, "pathname" | "search" | "hash" | "state" | "key">;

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
  return {
    settingsOpen,
    hideBackdrop,
    backdrop: settingsOpen ? backdrop : location,
    close: () => {
      // A host that supports dismissal owns the return to its native Chat.
      if (hideBackdrop && /\bRomeSettings\/1\b/.test(navigator.userAgent)) {
        navigate(
          { pathname: location.pathname, search: location.search, hash: "#rome-close-settings" },
          { replace: true, state: location.state },
        );
        return;
      }
      const { pathname, search, hash, state } = backdrop;
      navigate({ pathname, search, hash }, { state });
    },
  };
}
