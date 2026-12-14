import { shell, systemPreferences } from "electron";
import type { SettingsAccess } from "../app-shims/store";
import { SHARE_SELECTION_REQUESTED_KEY } from "../share-shortcut/state";

const ACCESSIBILITY_SETTINGS =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

/**
 * Whether Rome may read other apps through Accessibility, which Point and
 * Chat needs. When it may not, shows the user how to allow it: macOS's own
 * prompt the first time, which macOS shows once, then System Settings. The
 * share shortcut asks for the same permission, so either one's first press
 * counts as asked.
 */
export function canReadOtherApps(settings: SettingsAccess): boolean {
  if (systemPreferences.isTrustedAccessibilityClient(false)) return true;
  if (settings.read(SHARE_SELECTION_REQUESTED_KEY) === "true") {
    void shell.openExternal(ACCESSIBILITY_SETTINGS);
  } else {
    systemPreferences.isTrustedAccessibilityClient(true);
    settings.write(SHARE_SELECTION_REQUESTED_KEY, "true");
  }
  return false;
}
