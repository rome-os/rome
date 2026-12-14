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
 * Resolve the path to the prebuilt tray template icon.
 *
 * Packaged: Rome.app/Contents/Resources/tray/trayTemplate.png
 * Dev: packages/desktop/build/tray/trayTemplate.png (one or two parents up
 * depending on whether we're running from dist/main or src/main).
 *
 * The "Template" suffix is meaningful to macOS — `setTemplateImage(true)`
 * tells AppKit to recolor the icon to match the menubar's appearance, so
 * the source PNG should be pure black on transparent.
 */
function resolveTrayIcon(): Electron.NativeImage {
  const candidates: string[] = [];
  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, "tray", "trayTemplate.png"));
  }
  candidates.push(join(__dirname, "..", "..", "..", "build", "tray", "trayTemplate.png"));
  candidates.push(join(__dirname, "..", "..", "build", "tray", "trayTemplate.png"));

  for (const candidate of candidates) {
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
 * count, then Point and Chat, then Quit Rome. With no chats to list, such as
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
}

export interface TrayHandle {
  /** Reads the chats, the count and the locale again. Safe while the menu is open: it applies when the menu closes. */
  refresh(): void;
}

/**
 * The menu bar icon. A click opens its menu: the chats to open, then Quit
 * Rome. The count of unread messages shows beside the icon and on the Dock
 * icon.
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
    tray.setTitle(total ?? "", { fontType: "monospacedDigit" });
    // macOS draws it only while Rome may show notifications.
    app.dock?.setBadge(total ?? "");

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
        },
      ),
    );
    currentMenu = menu;
    menu.on("menu-will-show", () => {
      if (menu === currentMenu) menuOpen = true;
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
