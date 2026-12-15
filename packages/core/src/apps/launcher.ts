// Where an installed app shows in the dashboard and the iOS app. Contract:
// docs/concepts/apps.md.

/** The app the import-skill skill installs skills into. It carries skills and has no page of its own. */
export const SKILL_CARRIER_APP_ID = "user-skills";

/**
 * Whether the app shows on the launcher: the Apps page, the sidebar, search
 * and the app picker. An app off the launcher still opens by URL.
 */
export function isInLauncher(app: { appId: string; hideInLauncher?: boolean }): boolean {
  return app.appId !== SKILL_CARRIER_APP_ID && app.hideInLauncher !== true;
}

/** The setting that holds the dashboard sidebar's pins, in order. */
export const SIDEBAR_PINS_SETTING_KEY = "sidebarPins";

/** The ids of the apps pinned in a stored `sidebarPins` value. Entries that are not app pins are skipped. */
export function pinnedAppIds(stored: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(stored)) return ids;
  for (const entry of stored) {
    if (isAppPin(entry)) ids.add(entry.id);
  }
  return ids;
}

/**
 * The stored `sidebarPins` value with the app pinned, or unpinned. A new pin
 * goes at the end, and every other entry keeps its place. A value that is not
 * a list counts as empty.
 */
export function withAppPinned(stored: unknown, appId: string, pinned: boolean): unknown[] {
  const entries = Array.isArray(stored) ? stored : [];
  if (pinned && pinnedAppIds(entries).has(appId)) return entries;
  const others = entries.filter((entry) => !(isAppPin(entry) && entry.id === appId));
  return pinned ? [...others, { type: "app", id: appId }] : others;
}

function isAppPin(entry: unknown): entry is { type: "app"; id: string } {
  if (typeof entry !== "object" || entry === null) return false;
  const pin = entry as Record<string, unknown>;
  return pin.type === "app" && typeof pin.id === "string";
}
