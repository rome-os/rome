import { writeStored } from "./stored-preference";

/** The sidebar's last app list, drawn until the current one loads. It is the
 *  signed-in person's own: a member's leaves some of the guardian's apps out. */
export const SIDEBAR_APPS_KEY = "rome-sidebar-apps";

/** Forgets the list, as when another account signs in. */
export function clearSidebarApps(): void {
  writeStored(SIDEBAR_APPS_KEY, null);
}
