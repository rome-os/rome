import { isElectronShell } from "@/lib/electron-shell";

/** A tab for another site's page, opened during the click, before the link is
 *  known, so no popup blocker stops it. The Mac app opens none: it hands every
 *  page to the system browser. */
export function reservePageTab(): Window | null {
  return isElectronShell() ? null : window.open("", "_blank");
}

/** Opens the page `link` answers: in the reserved tab, through the Mac app in
 *  the system browser, or in this tab when the browser gave no tab. Rejects,
 *  with the reserved tab closed, when there is no link. */
export async function openReservedPage(
  tab: Window | null,
  link: () => Promise<string>,
): Promise<void> {
  let url: string;
  try {
    url = await link();
  } catch (error) {
    tab?.close();
    throw error;
  }
  if (tab) {
    tab.opener = null;
    tab.location.href = url;
  } else if (isElectronShell()) {
    window.open(url);
  } else {
    window.location.assign(url);
  }
}
