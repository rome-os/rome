import { existsSync } from "fs";
import { join } from "path";
import { app, BrowserWindow, Menu, Tray, nativeImage } from "electron";
import type { FloatingPill } from "./floating-pill";
import type { QuickStart } from "./quick-start";
import { acceleratorLabel, QUICK_START_DEFAULT } from "./quick-start/state";
import type { ShareShortcut } from "./share-shortcut";
import { SHARE_SHORTCUT_LABEL } from "./share-shortcut/state";
import { createLogger } from "./logger";
import { isQuitting, requestStopAndQuit } from "./lifecycle";
import type { DeviceStatus } from "./cloud/device-host";
import type { ComputerUsePane, createComputerUseSettings } from "./computer-use-settings";
import type { RuntimeStatus } from "./runtime/provider";
import type { Runtime } from "./runtime/runtime";
import type { RomeMenu } from "./rome-menu";

import type { DesktopLocale, DesktopLocaleSource } from "./locale";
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

export function statusLabel(status: RuntimeStatus | null, locale: DesktopLocale = "en"): string {
  const m = trayMessages[locale];
  if (!status) return m.starting;
  switch (status.phase) {
    case "ready":
      return m.ready;
    case "waiting_for_user":
      return status.primaryAction === "sign_in" ? m.signedOut : m.waiting;
    case "failed":
      return `${m.failed}${status.lastError ? ` — ${status.lastError}` : ""}`;
    default:
      return m.connecting;
  }
}

type ComputerUseState = ReturnType<ReturnType<typeof createComputerUseSettings>["status"]>["state"];

/**
 * One line for this Mac: whether Rome may use it, and when it may, whether it
 * is reachable or still needs the macOS grants for app windows. Signed out with
 * no window control on this platform, there is no line: the runtime status
 * already says so.
 */
export function thisMacLabel(
  device: DeviceStatus | null,
  computerUse?: ComputerUseState,
  locale: DesktopLocale = "en",
): string | null {
  const m = trayMessages[locale].thisMac;
  const fromGrants = () =>
    computerUse === "off"
      ? m.off
      : computerUse === "not_set_up" || computerUse === "needs_permission"
        ? m.needsPermission
        : m.on;
  if (!device || device.state === "off") return computerUse ? fromGrants() : null;
  if (!device.computerUse) return m.off;
  if (device.connection !== "connected") return m[device.connection];
  return fromGrants();
}

/** The tray's lines for the share shortcut: none until an app is chosen for it. */
export function shareShortcutItems(
  shareShortcut: Pick<ShareShortcut, "current" | "open" | "clear"> | null,
  locale: DesktopLocale = "en",
): Electron.MenuItemConstructorOptions[] {
  const m = trayMessages[locale];
  const target = shareShortcut?.current();
  if (!shareShortcut || !target) return [];
  return [
    {
      label: m.share(SHARE_SHORTCUT_LABEL, target.name),
      submenu: [
        { label: m.open(target.name), click: () => shareShortcut.open() },
        { label: m.clear(SHARE_SHORTCUT_LABEL), click: () => shareShortcut.clear() },
      ],
    },
  ];
}

/**
 * The tray's lines for the quick start box: open it, and turn its key off or
 * back on. Settings → General changes the key; this is the way to turn it off
 * from a Rome whose Settings has no such row yet.
 */
export function quickStartItems(
  quickStart: Pick<QuickStart, "shortcut" | "setShortcut" | "toggle"> | null,
  locale: DesktopLocale = "en",
): Electron.MenuItemConstructorOptions[] {
  if (!quickStart) return [];
  const m = trayMessages[locale];
  const { accelerator, label, registered } = quickStart.shortcut();
  const setKey = (next: string | null) => {
    try {
      quickStart.setShortcut(next);
    } catch (error) {
      log.warn(`Could not change the quick start key (${String(error)})`);
    }
  };
  return [
    {
      label: m.quickStart,
      submenu: [
        {
          label: m.quickStartOpen,
          // Shown, not registered: the key is global already, and works only
          // when this app holds it.
          ...(accelerator && registered ? { accelerator, registerAccelerator: false } : {}),
          click: () => quickStart.toggle(),
        },
        accelerator
          ? { label: m.clear(label ?? ""), click: () => setKey(null) }
          : {
              label: m.quickStartTurnOn(acceleratorLabel(QUICK_START_DEFAULT)),
              click: () => setKey(QUICK_START_DEFAULT),
            },
      ],
    },
  ];
}

export interface SetupTrayOptions {
  getMainWindow: () => BrowserWindow | null;
  ensureMainWindow: () => Promise<BrowserWindow> | BrowserWindow;
  /** Opens the open Rome's Settings page. */
  openSettings: () => void;
  /** The Rome menu: the account's Romes, updates, logs and sign-out. */
  romeMenu?: Pick<RomeMenu, "items" | "onChange" | "refresh">;
  /** Opens this computer's local audit log. Omitted, the menu has no such item. */
  openAuditLog?: () => void;
  runtime: Runtime;
  /** Null where the pill does not exist (every platform but macOS). */
  floatingPill: FloatingPill | null;
  /** The key that sends the selection to an app. Omitted or null off macOS. */
  shareShortcut?: ShareShortcut | null;
  /** The quick start box. Omitted or null off macOS. */
  quickStart?: QuickStart | null;
  /** This computer as a device. Without it the menu has no line for it. */
  device?: { status(): DeviceStatus; onChange(listener: () => void): void };
  locale?: DesktopLocaleSource;
  computerUseSettings?: Omit<ReturnType<typeof createComputerUseSettings>, "grantConfirmed">;
}

export function setupTray(options: SetupTrayOptions): Tray {
  const {
    getMainWindow,
    ensureMainWindow,
    openSettings,
    openAuditLog,
    runtime,
    floatingPill,
    shareShortcut,
    quickStart,
    device,
    computerUseSettings,
    romeMenu,
  } = options;

  tray = new Tray(resolveTrayIcon());
  tray.setToolTip("Rome");
  let currentMenu: Menu | null = null;
  let menuOpen = false;
  let pendingRebuildStatus: RuntimeStatus | null | undefined;

  const showWindow = async (): Promise<void> => {
    if (isQuitting()) return;
    const existing = getMainWindow();
    if (existing && !existing.isDestroyed()) {
      if (!existing.isVisible()) existing.show();
      existing.focus();
      return;
    }
    await ensureMainWindow();
  };

  const rebuildMenu = (status: RuntimeStatus | null): void => {
    if (!tray) return;
    // Replacing the native menu while it is open dismisses it on macOS.
    if (menuOpen) {
      pendingRebuildStatus = status;
      return;
    }

    const locale = options.locale?.resolve() ?? "en";
    const m = trayMessages[locale];
    const auditItem = openAuditLog ? { label: `${m.audit}…`, click: openAuditLog } : null;
    const quitting = isQuitting();
    const computerUse = computerUseSettings?.status();
    const thisMacLine = thisMacLabel(device?.status() ?? null, computerUse?.state, locale);
    const openPrivacyPane = (pane: ComputerUsePane) => {
      void computerUseSettings?.open(pane).catch((error) => {
        log.warn(`Could not open macOS privacy settings (${String(error)})`);
      });
    };
    const setupPermissions = () => {
      void computerUseSettings?.setup().catch((error) => {
        log.warn(`Could not open the Computer Use permission guide (${String(error)})`);
      });
    };
    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: m.show,
        click: () => {
          void showWindow();
        },
      },
      ...quickStartItems(quickStart ?? null, locale),
      { type: "separator" },
      {
        label: quitting ? m.quitting : statusLabel(status, locale),
        enabled: false,
      },
      ...(thisMacLine && !computerUse ? [{ label: thisMacLine, enabled: false }] : []),
      { type: "separator" },
      {
        label: m.settings,
        click: openSettings,
      },
      ...(romeMenu ? [{ label: m.rome.menu, submenu: romeMenu.items(locale) }] : []),
      ...(!computerUse && auditItem ? [auditItem] : []),
      ...(computerUse
        ? [
            {
              label: thisMacLine ?? m.thisMac.on,
              submenu: [
                ...(computerUse.helperPresent ? [{ label: m.setup, click: setupPermissions }] : []),
                { label: m.accessibility, click: () => openPrivacyPane("accessibility") },
                {
                  label: m.screenRecording,
                  click: () => openPrivacyPane("screenRecording"),
                },
                ...(auditItem ? [{ type: "separator" as const }, auditItem] : []),
              ],
            },
          ]
        : []),
      // The floating icon is off until it is ticked here, and this is the way
      // back after its own menu has hidden it.
      ...(floatingPill
        ? [
            {
              label: m.floatingIcon,
              type: "checkbox" as const,
              checked: floatingPill.isEnabled(),
              click: (item: Electron.MenuItem) => floatingPill.setEnabled(item.checked),
            },
          ]
        : []),
      // Chosen from an app's menu in Rome, so it is listed only once there is one.
      ...shareShortcutItems(shareShortcut ?? null, locale),
      { type: "separator" },
      {
        // No accelerator: tray menus cannot register shortcuts of their own,
        // so one printed here only advertises a key. The app menu's ⌘Q is the
        // other way out. The Rome keeps running in Rome Cloud; quitting only
        // disconnects this computer.
        label: m.quit,
        enabled: !quitting,
        click: () => {
          requestStopAndQuit();
        },
      },
    ];

    const menu = Menu.buildFromTemplate(template);
    currentMenu = menu;
    menu.on("menu-will-show", () => {
      if (menu !== currentMenu) return;
      menuOpen = true;
      void computerUseSettings?.refreshPermissions();
      // Read now, shown the next time the menu opens.
      void romeMenu?.refresh();
    });
    menu.on("menu-will-close", () => {
      if (menu !== currentMenu) return;
      menuOpen = false;
      if (pendingRebuildStatus !== undefined) {
        const pending = pendingRebuildStatus;
        pendingRebuildStatus = undefined;
        rebuildMenu(pending);
      }
    });
    tray.setContextMenu(menu);
  };

  rebuildMenu(runtime.getStatus());
  const refreshMenu = (status: RuntimeStatus | null) => {
    rebuildMenu(status);
    void computerUseSettings?.refreshPermissions();
  };
  device?.onChange(() => refreshMenu(runtime.getStatus()));
  const offPermissions = computerUseSettings?.onChange(() => rebuildMenu(runtime.getStatus()));
  const offLocale = options.locale?.onChange(() => refreshMenu(runtime.getStatus()));
  const offRomeMenu = romeMenu?.onChange(() => rebuildMenu(runtime.getStatus()));
  runtime.on("status", refreshMenu);
  shareShortcut?.onChange(() => refreshMenu(runtime.getStatus()));
  quickStart?.onChange(() => refreshMenu(runtime.getStatus()));
  // Hiding the pill from its own menu has to untick the box here.
  floatingPill?.onEnabledChange(() => refreshMenu(runtime.getStatus()));

  tray.on("click", () => {
    void showWindow();
  });

  // Prevent the tray icon from being garbage-collected if the wrapping
  // closure ever loses its only reference.
  app.on("before-quit", () => {
    offPermissions?.();
    offLocale?.();
    offRomeMenu?.();
    if (tray) {
      try {
        tray.destroy();
      } catch {
        // Already destroyed.
      }
      tray = null;
    }
  });

  return tray;
}
