import { BrowserWindow, dialog, type MessageBoxOptions } from "electron";

/**
 * Visible, or nothing. A sheet is attached to a window, and this app hides
 * its windows rather than closing them — so "a window exists" is a poor
 * proxy for "the user can see the sheet". Falling through to a windowless
 * dialog is the honest answer when everything is in the tray.
 */
function dialogWindow(): BrowserWindow | undefined {
  // The floating pill and the quitting notice are always-on-top slivers, and
  // with the main window in the tray the pill is the only visible window. A
  // sheet hung off either is unreadable, so they fall through to the
  // windowless dialog like everything else in the tray.
  const canHostDialog = (window: BrowserWindow): boolean =>
    !window.isDestroyed() && window.isVisible() && !window.isAlwaysOnTop();

  const focused = BrowserWindow.getFocusedWindow();
  if (focused && canHostDialog(focused)) return focused;
  return BrowserWindow.getAllWindows().find(canHostDialog);
}

/** A message box on a visible window, or on its own when none is. */
export function showAppDialog(options: MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
  const window = dialogWindow();
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
}
