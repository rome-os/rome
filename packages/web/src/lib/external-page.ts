import { isElectronShell } from "@/lib/electron-shell";

/**
 * A page on another site that the guardian goes to, such as a platform's
 * sign-in or install page. Every connect flow opens its pages through here:
 * in a new tab, or in the system browser from the Mac app, whose window has
 * no passkeys or keychain. The page never gets a handle back to Rome.
 */
export interface PlatformPage {
  /** Shows `url` in the page. */
  go(url: string): void;
  /** Closes the page, as when its link never came. */
  close(): void;
}

/** A page opened during the click, before its link is known, so no popup
 *  blocker stops it. Null when the browser blocked it anyway. */
export function reservePlatformPage(): PlatformPage | null {
  if (isElectronShell()) return { go: (url) => void window.open(url), close: () => {} };
  const tab = window.open("", "_blank");
  if (!tab) return null;
  tab.opener = null;
  return {
    go: (url) => {
      tab.location.href = url;
    },
    close: () => tab.close(),
  };
}

/**
 * Opens `url` now, from a click. False when the browser blocked it.
 * `noReferrer` keeps Rome's address from the page, at the cost of knowing
 * whether the browser blocked it: then it always answers true.
 */
export function openPlatformPage(url: string, { noReferrer = false } = {}): boolean {
  if (isElectronShell()) {
    window.open(url);
    return true;
  }
  if (noReferrer) {
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }
  const tab = window.open(url, "_blank");
  if (!tab) return false;
  tab.opener = null;
  return true;
}

/** Opens the page `link` answers in `page`, or in this tab when the browser
 *  blocked `page`. Rejects, with `page` closed, when there is no link. */
export async function openReservedPage(
  page: PlatformPage | null,
  link: () => Promise<string>,
): Promise<void> {
  let url: string;
  try {
    url = await link();
  } catch (error) {
    page?.close();
    throw error;
  }
  if (page) page.go(url);
  else window.location.assign(url);
}
