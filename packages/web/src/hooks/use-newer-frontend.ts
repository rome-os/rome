import { useEffect, useState } from "react";
import { fetchServedPage, newerFrontend } from "@/lib/newer-frontend";

/** How often a page in sight asks whether a newer frontend is served. */
export const NEWER_FRONTEND_CHECK_MS = 10 * 60_000;
/** A page coming back into sight asks at most this often. */
export const NEWER_FRONTEND_MIN_GAP_MS = 60_000;
const CHECK_TIMEOUT_MS = 10_000;

/**
 * Whether the server serves a newer frontend than the one this page runs:
 * the served page's scripts as one string when it does, null otherwise. Asked
 * when the page comes back into sight and every ten minutes while it is in
 * sight, never more than once a minute. Only the top page asks: an app tile
 * that loads the dashboard reloads with the page around it.
 */
export function useNewerFrontend(): string | null {
  const [scripts, setScripts] = useState<string | null>(null);
  useEffect(() => {
    if (window.self !== window.top) return;
    let disposed = false;
    let checking = false;
    // The page just loaded what the server serves.
    let last = Date.now();
    const check = async () => {
      if (checking || document.visibilityState === "hidden") return;
      if (Date.now() - last < NEWER_FRONTEND_MIN_GAP_MS) return;
      checking = true;
      last = Date.now();
      try {
        const served = await fetchServedPage(AbortSignal.timeout(CHECK_TIMEOUT_MS));
        if (!disposed && served) setScripts(newerFrontend(served));
      } finally {
        checking = false;
      }
    };
    const onShow = () => void check();
    const timer = window.setInterval(onShow, NEWER_FRONTEND_CHECK_MS);
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("focus", onShow);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
      window.removeEventListener("focus", onShow);
    };
  }, []);
  return scripts;
}
