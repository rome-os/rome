import { app, Menu, shell } from "electron";
import { requestStopAndQuit } from "./lifecycle";

const DOCS_URL = "https://romeos.cc/docs/rome";

export interface ApplicationMenuOptions {
  showDashboard(): void;
  /** Opens the open Rome's Settings page. */
  openSettings(): void;
  /** Updates, Logs, Instances and Log Out, shown below Settings. */
  romeItems(): Electron.MenuItemConstructorOptions[];
  /** The menu holding the Rome items is about to open: a chance to read what they show next. */
  onRomeMenuWillShow?(): void;
}

/**
 * Sets the app menu and returns a rebuild for when the Rome items change. A
 * rebuild while their menu is open waits until it closes, because replacing
 * the menu dismisses it.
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

    const romeItems = options.romeItems();

    const template: Electron.MenuItemConstructorOptions[] = [
      // App menu (macOS only). Everything about the application itself: its
      // version, its updates and logs, the Rome it opens.
      ...(isMac
        ? [
            {
              label: app.name,
              submenu: [
                // Electron names these two after app.name, which is the package
                // name. Naming the app instead would move its data folder and
                // its keychain entry, so only the labels say Rome.
                { role: "about" as const, label: "About Rome" },
                { type: "separator" as const },
                settingsItem,
                ...romeItems,
                { type: "separator" as const },
                { role: "services" as const },
                { type: "separator" as const },
                { role: "hide" as const, label: "Hide Rome" },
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
          ...(isMac ? [] : [{ type: "separator" as const }, settingsItem, ...romeItems, quitItem]),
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
    // The menu that holds the Rome items: the app menu on a Mac, File elsewhere.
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
