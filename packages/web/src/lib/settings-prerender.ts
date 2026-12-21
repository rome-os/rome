import { useSyncExternalStore } from "react";

const OPEN_EVENT = "rome:settings-open";
let waiting = false;

export function inPhoneAppWebView(userAgent: string): boolean {
  return /\bRome(?:iOS|Android)\//.test(userAgent);
}

/** The hosts check native-settings-prerender.txt before loading this document. */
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
  window.addEventListener(
    OPEN_EVENT,
    () => {
      waiting = false;
      document.documentElement.dataset.romeSettingsPrerender = "open";
    },
    { once: true },
  );
}

export function afterSettingsPrerender(run: () => void): void {
  if (waiting) window.addEventListener(OPEN_EVENT, run, { once: true });
  else run();
}

function subscribe(onOpen: () => void): () => void {
  window.addEventListener(OPEN_EVENT, onOpen);
  return () => window.removeEventListener(OPEN_EVENT, onOpen);
}

export function useSettingsPrerender(): boolean {
  return useSyncExternalStore(subscribe, () => waiting);
}
