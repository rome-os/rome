import { existsSync } from "fs";
import { join } from "path";
import { app, Menu, Tray, nativeImage } from "electron";
import { createLogger } from "./logger";
import { isQuitting, requestStopAndQuit } from "./lifecycle";
import type { DesktopLocale, DesktopLocaleSource } from "./locale";
import { chatPathFor } from "./notifications";
import { trayChatGroups, type TrayChat, unreadLabel } from "./tray-chats";
import { trayMessages } from "./tray-i18n";

const log = createLogger("tray");

let tray: Tray | null = null;

/**
 * The files the tray icon may be, nearest first: as packaged, then in
 * packages/desktop/build from dist/main or src/main.
 *
 * A Mac shows trayTemplate.png, pure black on transparent: the "Template"
 * suffix and `setTemplateImage(true)` tell AppKit to recolor it to match the
 * menu bar. Windows shows the app's own icon, which reads on a light or a dark
 * taskbar, from an .ico that holds each size the taskbar asks for.
 */
export function trayIconCandidates(
  platform: NodeJS.Platform,
  resourcesPath: string | undefined,
  dir: string,
): string[] {
  const [packaged, built] =
    platform === "darwin"
      ? ["trayTemplate.png", "tray/trayTemplate.png"]
      : ["icon.ico", "icon.ico"];
  return [
    ...(resourcesPath ? [join(resourcesPath, "tray", packaged)] : []),
    join(dir, "..", "..", "..", "build", built),
    join(dir, "..", "..", "build", built),
  ];
}

function resolveTrayIcon(): Electron.NativeImage {
  for (const candidate of trayIconCandidates(process.platform, process.resourcesPath, __dirname)) {
    if (existsSync(candidate)) {
      const img = nativeImage.createFromPath(candidate);
      if (!img.isEmpty()) {
        if (process.platform === "darwin") img.setTemplateImage(true);
        return img;
      }
    }
  }

  log.warn("Tray icon not found on disk; falling back to inline placeholder");
  // Inline 16×16 transparent PNG so a missing build artifact never crashes
  // app startup. Surfaces as a blank menubar slot until build/tray/* is
  // populated.
  const fallback = nativeImage.createFromBuffer(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAJElEQVQ4T2P8z8BQz0BAwMBIQJ2BYcANGDVg1IBRA0YNIDoaAABcpAIRwXjhOAAAAABJRU5ErkJggg==",
      "base64",
    ),
    { width: 16, height: 16 },
  );
  if (process.platform === "darwin") fallback.setTemplateImage(true);
  return fallback;
}

/**
 * The tray menu: a row for each chat {@link trayChatGroups} lists, with its
 * count, then Point and Chat, then the app's own items where it has no app
 * menu, then Quit Rome. With no chats to list, such as
 * before a Rome opens, it offers Open Rome instead, and the main window says why.
 */
export function trayMenuTemplate(
  chats: readonly TrayChat[] | null,
  actions: { openChat(chat: TrayChat): void; openRome(): void; pointChat?(): void },
  options: {
    locale?: DesktopLocale;
    quitting?: boolean;
    /** Whether rows can carry a badge. Without, the count goes in the label. */
    badges?: boolean;
    /** Point and Chat's key, printed beside it; null when off. Point and Chat is left out without it. */
    pointChatKey?: string | null;
    /** Settings and the Rome items, where no app menu holds them. */
    appItems?: Electron.MenuItemConstructorOptions[];
  } = {},
): Electron.MenuItemConstructorOptions[] {
  const badges = options.badges ?? true;
  const m = trayMessages[options.locale ?? "en"];
  const groups = chats ? trayChatGroups(chats).filter((group) => group.length > 0) : [];
  const rows: Electron.MenuItemConstructorOptions[] = groups.flatMap((group, index) => [
    ...(index > 0 ? [{ type: "separator" as const }] : []),
    ...group.map((chat): Electron.MenuItemConstructorOptions => {
      const count = unreadLabel(chat.unread);
      return {
        label: count && !badges ? `${chat.name} (${count})` : chat.name,
        ...(count && badges ? { badge: { content: count } } : {}),
        click: () => actions.openChat(chat),
      };
    }),
  ]);
  const pointChat: Electron.MenuItemConstructorOptions[] =
    options.pointChatKey !== undefined && actions.pointChat
      ? [
          {
            label: m.pointChat,
            // Printed only: the key is global, and the menu must not hold it too.
            ...(options.pointChatKey
              ? { accelerator: options.pointChatKey, registerAccelerator: false }
              : {}),
            click: () => actions.pointChat?.(),
          },
          { type: "separator" },
        ]
      : [];
  return [
    ...(rows.length > 0 ? rows : [{ label: m.openRome, click: () => actions.openRome() }]),
    { type: "separator" },
    ...pointChat,
    ...(options.appItems?.length ? [...options.appItems, { type: "separator" as const }] : []),
    {
      // No accelerator: tray menus cannot register shortcuts of their own,
      // so one printed here only advertises a key. The app menu's ⌘Q is the
      // other way out. The Rome keeps running in Rome Cloud; quitting only
      // disconnects this computer.
      label: m.quit,
      enabled: !options.quitting,
      click: () => requestStopAndQuit(),
    },
  ];
}

/** Menu item badges arrive with macOS 14. */
function menuBadges(): boolean {
  if (process.platform !== "darwin") return false;
  return Number.parseInt(process.getSystemVersion().split(".")[0] ?? "", 10) >= 14;
}

export interface SetupTrayOptions {
  /** Raises the main window, which shows the sign-in guide while no Rome is open. */
  showMainWindow: () => Promise<void>;
  /** Opens a path of the open Rome in the main window. */
  openChat: (path: string) => Promise<void>;
  /** The open Rome's chats as its dashboard last reported them, or null when there are none to list. */
  chats: () => readonly TrayChat[] | null;
  /** The open Rome's unread count, as it last said it, or null before it says one. */
  count: () => number | null;
  locale?: DesktopLocaleSource;
  /** Point and Chat's key and how to start it; null where the app has none. */
  pointChat?: () => { accelerator: string | null; start(): void } | null;
  /**
   * Settings and the Rome items, for a platform whose windows show no menu
   * bar. Absent on a Mac, where the app menu holds them.
   */
  appItems?: () => Electron.MenuItemConstructorOptions[];
  /** The menu is about to open: a chance to read what its items show next. */
  onMenuWillShow?: () => void;
  /** Shows the unread count, already formatted, or clears it with null; where the Dock does not. */
  showCount?: (count: string | null) => void;
}

export interface TrayHandle {
  /** Reads the chats, the count and the locale again. Safe while the menu is open: it applies when the menu closes. */
  refresh(): void;
}

/**
 * The menu bar icon, or on Windows the notification area's. Its menu lists the
 * chats to open, then Quit Rome. On a Mac the count of unread messages shows
 * beside the icon and on the Dock icon; on Windows in the icon's tooltip and
 * through `showCount`.
 */
export function setupTray(options: SetupTrayOptions): TrayHandle {
  const { showMainWindow, openChat, chats, count } = options;

  tray = new Tray(resolveTrayIcon());
  tray.setToolTip("Rome");
  let currentMenu: Menu | null = null;
  let menuOpen = false;
  let rebuildPending = false;

  const report = (what: string) => (error: unknown) =>
    log.warn(`Could not ${what} (${String(error)})`);

  const rebuild = (): void => {
    if (!tray) return;
    // Replacing the native menu while it is open dismisses it on macOS.
    if (menuOpen) {
      rebuildPending = true;
      return;
    }
    const listed = chats();
    const pointChat = options.pointChat?.() ?? null;
    // The Rome counts; the app only shows its number.
    const total = unreadLabel(count() ?? 0);
    const m = trayMessages[options.locale?.resolve() ?? "en"];
    if (process.platform === "darwin") {
      tray.setTitle(total ?? "", { fontType: "monospacedDigit" });
      // macOS draws it only while Rome may show notifications.
      app.dock?.setBadge(total ?? "");
    } else {
      // Nothing shows beside a Windows tray icon, so its tooltip says the count.
      tray.setToolTip(total ? m.unread(total) : "Rome");
      options.showCount?.(total);
    }

    const menu = Menu.buildFromTemplate(
      trayMenuTemplate(
        listed,
        {
          openChat: (chat) => {
            const path = chat.main ? chatPathFor(undefined) : chatPathFor(chat.id);
            if (path) void openChat(path).catch(report("open the chat"));
          },
          openRome: () => void showMainWindow().catch(report("open Rome")),
          pointChat: () => pointChat?.start(),
        },
        {
          locale: options.locale?.resolve(),
          quitting: isQuitting(),
          badges: menuBadges(),
          ...(pointChat ? { pointChatKey: pointChat.accelerator } : {}),
          ...(options.appItems ? { appItems: options.appItems() } : {}),
        },
      ),
    );
    currentMenu = menu;
    menu.on("menu-will-show", () => {
      if (menu !== currentMenu) return;
      menuOpen = true;
      options.onMenuWillShow?.();
    });
    menu.on("menu-will-close", () => {
      if (menu !== currentMenu) return;
      menuOpen = false;
      if (rebuildPending) {
        rebuildPending = false;
        rebuild();
      }
    });
    tray.setContextMenu(menu);
  };

  // A Windows tray icon opens its menu on a right click; a left click opens
  // the window, as it does for other apps there.
  if (process.platform !== "darwin") {
    tray.on("click", () => void showMainWindow().catch(report("open Rome")));
  }

  rebuild();
  const offLocale = options.locale?.onChange(rebuild);

  // Prevent the tray icon from being garbage-collected if the wrapping
  // closure ever loses its only reference.
  app.on("before-quit", () => {
    offLocale?.();
    if (tray) {
      try {
        tray.destroy();
      } catch {
        // Already destroyed.
      }
      tray = null;
    }
  });

  return { refresh: rebuild };
}
