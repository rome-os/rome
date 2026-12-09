/**
 * Session-storage key holding the served scripts that last reloaded this tab
 * on its own, so a newer frontend loads itself in at most once.
 */
export const FRONTEND_RELOAD_KEY = "rome-frontend-reload";

/** The same-origin scripts `doc` loads, as sorted paths with their query. */
function scriptsIn(doc: Document): string[] {
  const { origin } = window.location;
  return [...doc.querySelectorAll("script[src]")]
    .flatMap((script) => {
      const url = new URL(script.getAttribute("src") ?? "", origin);
      return url.origin === origin ? [url.pathname + url.search] : [];
    })
    .sort();
}

/**
 * The served page's scripts as one string, when this page did not load all of
 * them; null when it did. An upgrade renames every changed script, so a page
 * missing one runs an earlier frontend than the server now serves.
 */
export function newerFrontend(served: Document, loaded: Document = document): string | null {
  const scripts = scriptsIn(served);
  if (scripts.length === 0) return null;
  const have = new Set(scriptsIn(loaded));
  return scripts.every((script) => have.has(script)) ? null : scripts.join(" ");
}

/** The page the server serves now, or null when it does not answer with one. */
export async function fetchServedPage(signal?: AbortSignal): Promise<Document | null> {
  try {
    const res = await fetch("/", { cache: "no-store", credentials: "same-origin", signal });
    if (!res.ok || !res.headers.get("content-type")?.includes("text/html")) return null;
    return new DOMParser().parseFromString(await res.text(), "text/html");
  } catch {
    return null;
  }
}

/** The release the server runs, or null on a build without one or no answer. */
export async function fetchServedVersion(signal?: AbortSignal): Promise<string | null> {
  try {
    const res = await fetch("/api/build-info", {
      cache: "no-store",
      credentials: "include",
      signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { version?: unknown };
    return typeof body.version === "string" && body.version ? body.version : null;
  } catch {
    return null;
  }
}

/**
 * Claims the one reload for the frontend named by `scripts`. False when this
 * tab already reloaded for it and still runs the earlier one: another reload
 * would only repeat, so the guardian's own reload is left to do it.
 */
export function claimFrontendReload(scripts: string): boolean {
  try {
    if (window.sessionStorage.getItem(FRONTEND_RELOAD_KEY) === scripts) return false;
    window.sessionStorage.setItem(FRONTEND_RELOAD_KEY, scripts);
    return true;
  } catch {
    // Storage blocked: without a record a reload could loop, so do not.
    return false;
  }
}
