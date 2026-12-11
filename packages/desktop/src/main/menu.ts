import { app, Menu, shell } from "electron";
import { requestStopAndQuit } from "./lifecycle";

const DOCS_URL = "https://romeos.cc/docs/rome";

export interface ApplicationMenuOptions {
  showDashboard(): void;
  /** Opens the open Rome's Settings page. */
  openSettings(): void;
  openAuditLog(): void;
  /** The Rome menu's title and items, as the tray shows them. */
  rome(): { label: string; items: Electron.MenuItemConstructorOptions[] };
  /** The Rome menu is about to open: a chance to read what it shows next. */
  onRomeMenuWillShow?(): void;
}

/**
 * Sets the app menu and returns a rebuild for when the Rome menu's contents
 * change. A rebuild while that menu is open waits until it closes, because
 * replacing the menu dismisses it.
 */
export function setupApplicationMenu(options: ApplicationMenuOptions): { rebuild(): void } {
  const isMac = process.platform === "darwin";
  let open = false;
  let pending = false;

  const build = (): void => {
    // Tray-resident model: ⌘Q is the only quit, and it disconnects this
    // computer on its way out. `role: "close"` closes the focused window, which window.ts
    // intercepts and turns into a hide unless lifecycle.isQuitting() is true.
    const quitItem: Electron.MenuItemConstructorOptions = {
      label: "Quit Rome",
      accelerator: "CmdOrCtrl+Q",
      click: () => requestStopAndQuit(),
    };

    // The open Rome's Settings page: the app keeps no settings window of its own.
    const settingsItem: Electron.MenuItemConstructorOptions = {
      label: "Settings…",
      accelerator: "CmdOrCtrl+,",
      click: () => options.openSettings(),
    };

    // This computer's record of the remote requests it ran. Local only: no page can open it.
    const auditItem: Electron.MenuItemConstructorOptions = {
      label: "Computer Use Log…",
      click: () => options.openAuditLog(),
    };

    const rome = options.rome();
    const romeItem: Electron.MenuItemConstructorOptions = {
      label: rome.label,
      submenu: rome.items,
    };

    const template: Electron.MenuItemConstructorOptions[] = [
      // App menu (macOS only). Everything about the application itself: its
      // version, the Rome it opens, its updates and logs.
      ...(isMac
        ? [
            {
              label: app.name,
              submenu: [
                { role: "about" as const },
                { type: "separator" as const },
                settingsItem,
                romeItem,
                auditItem,
                { type: "separator" as const },
                { role: "services" as const },
                { type: "separator" as const },
                { role: "hide" as const },
                { role: "hideOthers" as const },
                { role: "unhide" as const },
                { type: "separator" as const },
                quitItem,
              ],
            } as Electron.MenuItemConstructorOptions,
          ]
        : []),

      // File menu. On macOS this is Electron's own `fileMenu` role spelled out:
      // one Close. Not the role itself, because its non-mac branch is
      // `role: "quit"`, which calls app.quit() directly and would skip
      // disconnecting this computer.
      //
      // Windows and Linux have no app menu, so what lives there on a Mac hangs
      // here.
      {
        label: "File",
        submenu: [
          { role: "close" },
          ...(isMac
            ? []
            : [{ type: "separator" as const }, settingsItem, romeItem, auditItem, quitItem]),
        ],
      },

      {
        label: "Edit",
        submenu: [
          { role: "undo" },
          { role: "redo" },
          { type: "separator" },
          { role: "cut" },
          { role: "copy" },
          { role: "paste" },
          { role: "pasteAndMatchStyle" },
          { role: "delete" },
          { role: "selectAll" },
        ],
      },

      // View menu. The dashboard entry is here rather than under Window because
      // it navigates content — and because it is the only way back when a
      // provider's OAuth page has taken over this frameless window.
      {
        label: "View",
        submenu: [
          {
            label: "Show Rome Dashboard",
            accelerator: "CmdOrCtrl+Shift+D",
            click: () => options.showDashboard(),
          },
          { type: "separator" },
          { role: "reload" },
          { role: "forceReload" },
          { type: "separator" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
          { type: "separator" },
          { role: "togglefullscreen" },
          { type: "separator" },
          { role: "toggleDevTools" },
        ],
      },

      // The role is what makes AppKit list the open windows; a hand-rolled
      // Window menu gets minimize and zoom but never the list.
      { role: "windowMenu" },

      {
        role: "help",
        submenu: [
          {
            label: "Rome Help",
            click: () => {
              void shell.openExternal(DOCS_URL);
            },
          },
        ],
      },
    ];

    const menu = Menu.buildFromTemplate(template);
    // The menu that holds the Rome menu: the app menu on a Mac, File elsewhere.
    const holder = menu.items[0]?.submenu;
    holder?.on("menu-will-show", () => {
      open = true;
      options.onRomeMenuWillShow?.();
    });
    holder?.on("menu-will-close", () => {
      open = false;
      if (pending) {
        pending = false;
        build();
      }
    });
    Menu.setApplicationMenu(menu);
  };

  build();
  return {
    rebuild: () => {
      if (open) pending = true;
      else build();
    },
  };
}
