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
