import { useEffect, useSyncExternalStore } from "react";

export const SETTINGS_OPEN_EVENT = "rome:settings-open";
/** The native app changed an AI account while this document was open. */
export const AI_TOOLS_CHANGED_EVENT = "rome:ai-tools-changed";
export const HOST_CLOSE_SETTINGS_EVENT = "rome:host-close-settings";
let waiting = false;

/**
 * Whether the page runs in a phone app's web view rather than a browser. The
 * iOS app's names itself `RomeiOS/<version>` in the user agent, the Android
 * app's `RomeAndroid/<version>`.
 */
export function inPhoneAppWebView(userAgent: string): boolean {
  return /\bRome(?:iOS|Android)\//.test(userAgent);
}

/**
 * The hosts check native-settings-prerender.txt before loading this document.
 * Dashboard effects that write on mount must go through afterSettingsPrerender
 * or useSettingsPrerender. WKWebView's navigation delegate cannot gate fetches.
 */
export function prepareSettingsPrerender(): void {
  const { pathname, search, hash } = window.location;
  if (pathname !== "/settings/general" || !inPhoneAppWebView(navigator.userAgent)) return;
  const params = new URLSearchParams(search);
  if (params.get("romePrerender") !== "1") return;

  params.delete("romePrerender");
  const query = params.toString();
  window.history.replaceState(
    window.history.state,
    "",
    `${pathname}${query ? `?${query}` : ""}${hash}`,
  );

  waiting = true;
  document.documentElement.dataset.romeSettingsPrerender = "waiting";
  document.documentElement.dataset.romeSettingsPrerenderRouting = "1";
  window.addEventListener(
    SETTINGS_OPEN_EVENT,
    () => {
      waiting = false;
      document.documentElement.dataset.romeSettingsPrerender = "open";
      delete document.documentElement.dataset.romeSettingsNavigationId;
    },
    { once: true },
  );
}

export function afterSettingsPrerender(run: () => void): void {
  if (waiting) window.addEventListener(SETTINGS_OPEN_EVENT, run, { once: true });
  else run();
}

export function acceptSettingsNavigation(path: string, id: unknown) {
  if (!waiting || typeof id !== "string" || !id || !path.startsWith("/settings/")) return undefined;
  document.documentElement.dataset.romeSettingsNavigationId = id;
  return {
    settingsNavigationId: id,
    settingsHideSidebar:
      new URL(path, window.location.href).searchParams.get("hideSidebar") === "1",
  };
}

export function settingsNavigation(state: unknown) {
  if (state && typeof state === "object" && "settingsNavigationId" in state) {
    const id = state.settingsNavigationId;
    const hideSidebar = "settingsHideSidebar" in state ? state.settingsHideSidebar : undefined;
    if (typeof id === "string") {
      return {
        settingsNavigationId: id,
        settingsHideSidebar: typeof hideSidebar === "boolean" ? hideSidebar : undefined,
      };
    }
  }
}

function subscribe(onOpen: () => void): () => void {
  window.addEventListener(SETTINGS_OPEN_EVENT, onOpen);
  return () => window.removeEventListener(SETTINGS_OPEN_EVENT, onOpen);
}

export function useSettingsPrerender(): boolean {
  return useSyncExternalStore(subscribe, () => waiting);
}

export function useBeforeSettingsHostClose(open: boolean, cleanup: () => void): void {
  useEffect(() => {
    if (!open) return;
    // Capture starts cleanup before the backdrop listener unmounts Settings.
    window.addEventListener(HOST_CLOSE_SETTINGS_EVENT, cleanup, true);
    return () => window.removeEventListener(HOST_CLOSE_SETTINGS_EVENT, cleanup, true);
  }, [cleanup, open]);
}
