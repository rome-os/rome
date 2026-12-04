import { app, BrowserWindow, shell } from "electron";
import { isQuitting } from "./lifecycle";

/**
 * What the Mac app's floating panels share: the share shortcut's app panel and
 * the quick start box. Each is an NSPanel kept between presses, so the next
 * press opens it at once.
 */

/**
 * Makes `win` follow the user to the Space, and the full-screen app, they
 * press its key in, send links out to the system browser, and hide rather
 * than close.
 */
export function keepFloatingPanel(win: BrowserWindow, dismiss: () => void): void {
  // Skipping the process-type change keeps Rome's Dock icon.
  win.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  // As in the main window: a new window is a link out, for the system browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.on("close", (event) => {
    if (isQuitting()) return;
    event.preventDefault();
    dismiss();
  });
}

/**
 * Hides `panel` and hands the keyboard back to the app the user came from,
 * unless Rome has a window of its own in view to go back to.
 */
export function hideFloatingPanel(panel: BrowserWindow | null): void {
  if (!panel || panel.isDestroyed() || !panel.isVisible()) return;
  const wasFocused = panel.isFocused();
  panel.hide();
  const otherVisible = BrowserWindow.getAllWindows().some(
    (w) => w !== panel && !w.isDestroyed() && w.isVisible(),
  );
  if (wasFocused && !otherVisible) app.hide();
}
