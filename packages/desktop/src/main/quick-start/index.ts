import path from "path";
import { app, BrowserWindow, globalShortcut, ipcMain, screen } from "electron";
import type { SettingsAccess } from "../app-shims/store";
import { hideFloatingPanel, keepFloatingPanel } from "../floating-panel";
import { isInstanceSender } from "../ipc-trust";
import { createLogger } from "../logger";
import { chatPathFor } from "../notifications";
import {
  acceleratorLabel,
  QUICK_PANEL_HEIGHT,
  QUICK_PANEL_WIDTH,
  QUICK_START_KEY,
  QUICK_START_PATH,
  quickPanelBounds,
  quickPanelHeight,
  readQuickStartShortcut,
} from "./state";

const log = createLogger("quick-start");

const PRELOAD_PATH = path.join(__dirname, "..", "preload", "index.js");

/** The quick start key as Settings and the tray show it. */
export interface QuickStartShortcut {
  /** The accelerator, or null when the user turned the key off. */
  accelerator: string | null;
  /** The key as macOS prints it, such as ⌥Space; null when off. */
  label: string | null;
  /** False when another app holds the key, so pressing it does nothing. */
  registered: boolean;
}

export interface QuickStart {
  shortcut(): QuickStartShortcut;
  /** Makes `accelerator` the key, or turns the key off with null. Throws, keeping the old key, when another app holds it. */
  setShortcut(accelerator: string | null): QuickStartShortcut;
  /** Lets the key through to Settings while it records a new one. */
  setRecording(recording: boolean): void;
  /** Opens the box, or hides it when it is in front. */
  toggle(): void;
  /** One consumer (the tray); a second call replaces the first. */
  onChange(callback: () => void): void;
}

export interface QuickStartDeps {
  /** The origin of the Rome the app has open, or null while it has none. */
  origin(): string | null;
  /** Whether that Rome is reachable now. */
  isReady(): boolean;
  /** Shows the main window, for a press while the Rome needs the user. */
  showMainWindow(): Promise<void>;
  /** Shows the main window on `path` of the open Rome. */
  openChat(path: string): Promise<void>;
}

/**
 * The quick start box: a key that opens a small box, wherever the user is,
 * for a message to their Concierge. Sending it opens that chat in the main
 * window. The box is the Rome's own `/quick` page, which picks the chat and
 * sends the message; this side owns the key and the window.
 */
export function setupQuickStart(settings: SettingsAccess, deps: QuickStartDeps): QuickStart {
  let panel: BrowserWindow | null = null;
  let loadedUrl: string | null = null;
  let registered: string | null = null;
  let recording = false;
  let changed: (() => void) | null = null;

  const current = (): string | null => readQuickStartShortcut(settings);

  const shortcut = (): QuickStartShortcut => {
    const accelerator = current();
    return {
      accelerator,
      label: accelerator ? acceleratorLabel(accelerator) : null,
      registered: accelerator !== null && registered === accelerator,
    };
  };

  const dismiss = (): void => hideFloatingPanel(panel);

  const ensurePanel = (): BrowserWindow => {
    if (panel && !panel.isDestroyed()) return panel;
    const created = new BrowserWindow({
      width: QUICK_PANEL_WIDTH,
      height: QUICK_PANEL_HEIGHT.min,
      // An NSPanel takes the keyboard without bringing Rome's other windows
      // forward, so the user types over the app they were in.
      type: "panel",
      frame: false,
      resizable: false,
      alwaysOnTop: true,
      fullscreenable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      show: false,
      webPreferences: {
        preload: PRELOAD_PATH,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });
    keepFloatingPanel(created, dismiss);
    // A click in another app is the user moving on.
    created.on("blur", () => {
      if (!created.isDestroyed() && created.isVisible()) created.hide();
    });
    created.on("closed", () => {
      if (panel === created) {
        panel = null;
        loadedUrl = null;
      }
    });
    panel = created;
    return created;
  };

  const show = (): void => {
    const origin = deps.origin();
    // Signed out, choosing a Rome, or not connected yet: the main window is
    // where the user can act on that.
    if (!origin || !deps.isReady()) {
      void deps.showMainWindow();
      return;
    }
    const win = ensurePanel();
    const cursor = screen.getCursorScreenPoint();
    const workArea = screen.getDisplayNearestPoint(cursor).workArea;
    win.setBounds(quickPanelBounds(workArea, win.getSize()[1] ?? QUICK_PANEL_HEIGHT.min));
    const url = new URL(QUICK_START_PATH, origin).toString();
    // Kept loaded between presses; another Rome, or a failed load, loads again.
    if (loadedUrl !== url) {
      loadedUrl = url;
      win.loadURL(url).catch((err: unknown) => {
        log.warn(`The quick start page did not load (${String(err)})`);
        if (loadedUrl === url) loadedUrl = null;
      });
    }
    win.show();
    win.focus();
  };

  const toggle = (): void => {
    if (panel && !panel.isDestroyed() && panel.isVisible() && panel.isFocused()) {
      dismiss();
      return;
    }
    show();
  };

  const register = (accelerator: string | null): boolean => {
    if (registered) {
      globalShortcut.unregister(registered);
      registered = null;
    }
    if (!accelerator) return true;
    let ok = false;
    try {
      ok = globalShortcut.register(accelerator, toggle);
    } catch (err) {
      log.warn(`Could not register ${accelerator} (${String(err)})`);
    }
    if (ok) registered = accelerator;
    return ok;
  };

  // The page answers through these. Only the box's own page, on the open
  // Rome, may: the main window loads the same preload.
  const fromPanel = (event: Electron.IpcMainEvent): boolean =>
    panel !== null &&
    !panel.isDestroyed() &&
    event.sender === panel.webContents &&
    isInstanceSender(event, deps.origin());

  ipcMain.on("quickStart:sent", (event, chatId: unknown) => {
    if (!fromPanel(event)) return;
    const chatPath = chatPathFor(typeof chatId === "string" ? chatId : undefined);
    if (!chatPath) return;
    panel?.hide();
    void deps.openChat(chatPath).catch((err: unknown) => {
      log.warn(`Opening the chat after a quick start failed (${String(err)})`);
    });
  });

  ipcMain.on("quickStart:close", (event) => {
    if (fromPanel(event)) dismiss();
  });

  ipcMain.on("quickStart:resize", (event, height: unknown) => {
    if (!fromPanel(event) || !panel || typeof height !== "number") return;
    const [width] = panel.getSize();
    panel.setSize(width ?? QUICK_PANEL_WIDTH, quickPanelHeight(height));
  });

  const initial = current();
  if (initial && !register(initial)) {
    log.warn(`${acceleratorLabel(initial)} is used by another app, so quick start has no key`);
  }
  app.on("will-quit", () => register(null));

  return {
    shortcut,
    setShortcut: (accelerator) => {
      recording = false;
      const previous = current();
      if (!register(accelerator)) {
        register(previous);
        throw new Error(
          `${accelerator ? acceleratorLabel(accelerator) : ""} is used by another app.`,
        );
      }
      settings.write(QUICK_START_KEY, accelerator ?? "");
      changed?.();
      return shortcut();
    },
    setRecording: (next) => {
      if (next === recording) return;
      recording = next;
      register(next ? null : current());
    },
    toggle,
    onChange: (callback) => {
      changed = callback;
    },
  };
}
