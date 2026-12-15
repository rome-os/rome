import { dirname, join } from "node:path";
import { createHelperPermissionCache } from "@rome-os/node-core/host";
import {
  app,
  BrowserWindow,
  type IpcMainInvokeEvent,
  dialog,
  net,
  Notification,
  powerSaveBlocker,
  session,
  shell,
} from "electron";
import { initDatabase } from "./db/database";
import { createLogger, LOG_FILE } from "./logger";
import {
  clearDashboardLanguagePreference,
  createMainWindow,
  isOnboardingPage,
  loadDashboard,
  shouldNavigateToDashboard,
} from "./window";
import {
  desktopSettings,
  readDeviceEnabled,
  readKeepDisplayOn,
  readRuntimeTarget,
  registerIpcHandlers,
  writeDeviceEnabled,
  writeKeepDisplayOn,
  writeRuntimeTarget,
} from "./ipc";
import { isQuitting, requestStopAndQuit, setupLifecycle } from "./lifecycle";
import { setupUpdater, updateManager } from "./updater";
import { RESTART_BUTTON, updateDialogFor } from "./update-dialog";
import { setupTray } from "./tray";
import type { TrayChat } from "./tray-chats";
import { openPath, showDesktopNotification } from "./notifications";
import { setupApplicationMenu } from "./menu";
import { createRomeMenu } from "./rome-menu";
import { showAppDialog } from "./app-dialog";
import { shouldReturnToDashboard } from "./startup-surface";
import type { RuntimeStatus } from "./runtime/provider";
import { RuntimeController } from "./runtime/controller";
import { requireRuntimeTarget } from "./runtime/target";
import { RemoteRuntime } from "./runtime/remote";
import { DEV_DASHBOARD_URL_ENV, DevUrlRuntime, resolveDevDashboardUrl } from "./runtime/dev-url";
import type { Runtime } from "./runtime/runtime";
import { createCloudAccount, deviceName } from "./cloud/electron";
import { DeviceHost, type DeviceStatus } from "./cloud/device-host";
import { createComputerUseSettings } from "./computer-use-settings";
import { removeLegacyComputerUse } from "./computer-use-legacy";
import { adoptLoginShellPath } from "./cloud/login-path";
import { KeepAwake } from "./keep-awake";
import { consumeProtocolFromArgv, registerProtocolClient, setupProtocolHandler } from "./protocol";
import { openAudit, registerAuditHandlers } from "./audit";
import { createAuditWindow } from "./window";
import {
  createDesktopLocale,
  registerDesktopLocaleHandlers,
  registerLocaleHandler,
} from "./locale";
import { dashboardOrigin, installMicrophonePermission } from "./microphone-permission";
import { createMacOnboarding, registerMacSetupCompletion } from "./mac-onboarding";
import { registerMacPermissionHandlers } from "./mac-permissions";
import { isOnboardingSender } from "./ipc-trust";
import { appShimsSupported, setupAppShims } from "./app-shims";
import { APP_SHIM_LAUNCH_ARG } from "./app-shims/bundle";
import { setupShareShortcut } from "./share-shortcut";
import { canReadOtherApps } from "./point-chat/access";
import { type QuickStart, type ShortcutState, setupQuickStart } from "./quick-start";
import { quickStartHelperPath, quickStartLogoPath } from "./quick-start/helper-path";
import { refusedLaunchSwitches } from "./launch-switches";
import { unreadDot } from "./taskbar-badge";
import { trayMessages } from "./tray-i18n";

const log = createLogger("main");

/** electron-builder.yml's appId. */
const WINDOWS_APP_USER_MODEL_ID = "com.rome.desktop";

let mainWindow: BrowserWindow | null = null;
// Chosen in bootstrap, once the settings database says which Rome this launch
// opens.
let runtime: Runtime;
const macOnboarding = createMacOnboarding(process.platform, desktopSettings);

const openMainWindow = (show = true) =>
  createMainWindow(runtime, { show, macSetupDue: macOnboarding.isDue });

const netFetch: typeof fetch = (input, init) =>
  net.fetch(input instanceof URL ? input.toString() : input, init);

async function openDebugLog(): Promise<void> {
  const error = await shell.openPath(LOG_FILE);
  if (error) throw new Error(error);
}

/** The version of the update downloaded and waiting for a restart, or null. */
function downloadedUpdate(): string | null {
  const status = updateManager.getStatus();
  return status.state === "downloaded" ? status.updateVersion : null;
}

async function bootstrap() {
  try {
    log.info("Bootstrap starting...");

    initDatabase();
    log.info("Database initialized");

    // A staging override that is not an exact https origin throws here, and
    // with no Rome Cloud there is nothing this app can open.
    const cloudAccount = createCloudAccount();
    const devDashboardUrl = resolveDevDashboardUrl(
      app.isPackaged,
      process.env[DEV_DASHBOARD_URL_ENV],
    );
    const locale = createDesktopLocale(app);
    const openAuditWindow = () => createAuditWindow(locale);
    let savedTarget = readRuntimeTarget();
    const controller = new RuntimeController({
      cloudAccount,
      savedTarget,
      writeTarget: (target) => {
        writeRuntimeTarget(target);
        // A different Rome brings its own language. The first pick keeps the one
        // chosen on the welcome page.
        if (
          savedTarget.instance &&
          (target.instance?.id !== savedTarget.instance.id ||
            target.instance?.origin !== savedTarget.instance.origin)
        )
          locale.setAppPreference(null);
        savedTarget = target;
      },
      createRemote: (instance, onSelect) =>
        new RemoteRuntime(instance, {
          account: cloudAccount,
          fetchImpl: netFetch,
          openLogs: openDebugLog,
          openCloud: () =>
            shell.openExternal(new URL("/dashboard", cloudAccount.cloudOrigin).toString()),
          onSelect,
        }),
      relaunch: () => {
        app.relaunch();
        requestStopAndQuit();
      },
      override: devDashboardUrl
        ? new DevUrlRuntime(devDashboardUrl, { openLogs: openDebugLog })
        : null,
    });
    runtime = controller.runtime;
    const keepAwake = new KeepAwake(powerSaveBlocker, readKeepDisplayOn);
    // Opened before the device connects, and never fatal: an unavailable log makes this
    // computer refuse remote requests and shows why in Rome → Logs → Computer Use Logs…
    const audit = await openAudit();
    if (audit.state.state === "unavailable")
      log.warn(`Audit log unavailable: ${audit.state.message}`);
    registerAuditHandlers(audit, locale.resolve);
    const instanceOrigin = () =>
      dashboardOrigin(devDashboardUrl, controller.activeTarget().instance?.origin);
    registerDesktopLocaleHandlers(locale);
    registerLocaleHandler(() => (isQuitting() ? null : instanceOrigin()), locale.setAppPreference);
    const signOut = async () => {
      // Sign-out can relaunch the app, so clear the renderer's choice first.
      await clearDashboardLanguagePreference(mainWindow, instanceOrigin()).catch((error) => {
        log.warn(`Could not clear the dashboard language preference (${String(error)})`);
      });
      macOnboarding.signedOut();
      await controller.signOut();
      locale.setAppPreference(null);
    };
    const permissionCache = createHelperPermissionCache();
    let computerUseHelperPath: string | undefined;
    let computerUseSettings: ReturnType<typeof createComputerUseSettings> | undefined;
    if (process.platform === "darwin") {
      // The helper sits beside the app's executable, or where scripts/build-computer-use.mjs
      // put it in a development run. Started as the app's child, it uses the app's grants.
      computerUseHelperPath = app.isPackaged
        ? join(dirname(process.execPath), "rome-computer-use")
        : join(__dirname, "..", "..", "native", "rome-computer-use");
      computerUseSettings = createComputerUseSettings(computerUseHelperPath, readDeviceEnabled, {
        settings: desktopSettings,
        permissionCache,
        getLocale: locale.resolve,
      });
      if (app.isPackaged) {
        void removeLegacyComputerUse({ settings: desktopSettings }).catch((error) =>
          log.warn(`Could not remove the earlier Computer Use helper: ${error}`),
        );
      }
    }
    const refreshPermissions = () => {
      if (!isQuitting()) computerUseSettings?.refreshForLifecycle();
    };
    app.on("activate", () => {
      if (!isQuitting()) computerUseSettings?.refreshForLifecycle({ activate: true });
    });
    app.on("browser-window-focus", refreshPermissions);

    const withKeepDisplayOn = (status: DeviceStatus): DeviceStatus =>
      status.state === "off" ? status : { ...status, keepDisplayOn: readKeepDisplayOn() };
    // Only the app's own pages and the open Rome hear it, as with device:get.
    const sendDeviceStatus = (status: DeviceStatus): void => {
      const origin = controller.activeTarget().instance?.origin;
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.isDestroyed()) continue;
        const url = window.webContents.getURL();
        if (url.startsWith("file:") || (origin && url.startsWith(`${origin}/`))) {
          window.webContents.send("device:status", status);
        }
      }
    };

    // The open Rome's unread count, as its dashboard or a Rome Cloud push last said
    // it, whichever came later (docs/domains/chats.md#app-icon-badge).
    let trayCount: { origin: string; count: number } | null = null;
    // The tray is set up later; until then a new count waits for it.
    let refreshTray = (): void => {};

    // The credential file is shared by every build on this computer, so a dev
    // window would connect as the same device and take over its connection.
    const deviceHost = !devDashboardUrl
      ? new DeviceHost({
          cloudOrigin: cloudAccount.cloudOrigin,
          deviceName: deviceName(),
          credential: () => cloudAccount.credential(),
          enabled: readDeviceEnabled,
          signOut,
          prepare: process.platform === "darwin" ? adoptLoginShellPath : undefined,
          computerUseHelperPath,
          permissionCache,
          computerUseLocale: locale.resolve,
          computerUseRequested: () => computerUseSettings?.optedIn ?? false,
          audit,
          // Rome Cloud also sends each push to the desktop apps of the person it is for.
          onNotification: (notification) =>
            showDesktopNotification(notification, {
              mainWindow: () => (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null),
              openInstance: () => controller.activeTarget().instance,
              showMainWindow: async () => {
                await showMainWindow();
                return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
              },
              deferNavigation: macOnboarding.deferNavigation,
              createNotification: (options) => new Notification(options),
            }),
          // Rome Cloud pushes the open Rome's count to this app as it pushes it to
          // the phone; another Rome's count is not this window's.
          onBadge: (badge) => {
            const instance = controller.activeTarget().instance;
            if (!instance || instance.id !== badge.instanceId) return;
            const origin = instanceOrigin();
            if (origin) trayCount = { origin, count: badge.count };
            refreshTray();
          },
          onStatus: (status) => {
            keepAwake.sync(status);
            sendDeviceStatus(withKeepDisplayOn(status));
          },
        })
      : null;
    // A dev window opened through DEV_DASHBOARD_URL_ENV never connects this
    // computer; every other launch does once it is signed in.
    const device = {
      status: (): DeviceStatus => withKeepDisplayOn(deviceHost?.status() ?? { state: "off" }),
      start: async () => {
        if (!isQuitting()) await deviceHost?.start();
      },
      setEnabled: async (enabled: boolean) => {
        writeDeviceEnabled(enabled);
        if (!enabled) computerUseSettings?.invalidatePermissions();
        if (enabled) refreshPermissions();
        await deviceHost?.stop();
        await device.start();
      },
      setKeepDisplayOn: (on: boolean) => {
        writeKeepDisplayOn(on);
        keepAwake.refresh();
        sendDeviceStatus(device.status());
      },
    };
    // Every sign-out the person asks for: the welcome page's and the app menu's.
    const signOutOfCloud = async () => {
      cloudAccount.cancelSignIn();
      if (deviceHost) await deviceHost.signOut();
      else await signOut();
    };
    const active = controller.activeTarget();
    log.info(
      devDashboardUrl
        ? `Opening ${devDashboardUrl} from ${DEV_DASHBOARD_URL_ENV}`
        : `Opening Rome Cloud${active.instance ? ` (${active.instance.origin})` : ""}`,
    );

    // Apps on the Desktop load their page only once this Rome is reachable
    // and its session restored (see the status handler below).
    let markRuntimeReady = (): void => undefined;
    const runtimeReady = new Promise<void>((resolve) => {
      markRuntimeReady = resolve;
    });
    const appShims = setupAppShims(desktopSettings, () => runtimeReady);
    // Reading another app's selection is macOS Accessibility.
    const shareShortcut =
      process.platform === "darwin"
        ? setupShareShortcut(desktopSettings, () => runtimeReady)
        : null;
    // Declared before the main window functions it opens, which come later.
    let quickStart: QuickStart | null = null;
    // The open Rome's chats as its dashboard last reported them, for the tray,
    // which is set up later.
    let trayChats: { origin: string; chats: TrayChat[] } | null = null;
    const getOnboardingWindow = (event: IpcMainInvokeEvent) => {
      const win = mainWindow;
      return win &&
        !win.isDestroyed() &&
        win.webContents === event.sender &&
        isOnboardingSender(event)
        ? win
        : null;
    };
    const stopMacPermissions =
      computerUseSettings &&
      registerMacPermissionHandlers(desktopSettings, computerUseSettings, () =>
        isQuitting() ? null : instanceOrigin(),
      );
    registerMacSetupCompletion({
      getOnboardingWindow,
      ready: () => runtime.isReady(),
      complete: (action) => macOnboarding.complete(runtime.getDashboardUrl(), action),
      stopPermissions: (win) => stopMacPermissions?.(win.webContents),
      navigate: loadDashboard,
    });
    registerIpcHandlers(controller, {
      openAuditWindow,
      cloudAccount,
      locale: locale.resolve,
      onboardingStatus: macOnboarding.status,
      signOut: signOutOfCloud,
      // The Rome items are set up below; the Rome's dashboard asks only once it is open.
      confirmSignOut: () => romeMenu.signOut(),
      device,
      apps: appShimsSupported() ? appShims : undefined,
      shareShortcut: shareShortcut ?? undefined,
      quickStart: () => quickStart,
      appUpdate: {
        version: downloadedUpdate,
        install: async () => {
          await updateManager.installUpdate();
        },
      },
      trayChats: (origin, chats, count) => {
        trayChats = { origin, chats };
        if (count !== undefined) trayCount = { origin, count };
        refreshTray();
      },
    });

    // The open Rome hears when an update is downloaded, and nothing more.
    let offeredUpdate = downloadedUpdate();
    updateManager.onChange(() => {
      const version = downloadedUpdate();
      if (version === offeredUpdate) return;
      offeredUpdate = version;
      const origin = instanceOrigin();
      if (!origin) return;
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.isDestroyed() || !window.webContents.getURL().startsWith(`${origin}/`)) continue;
        window.webContents.send("appUpdate:changed", version);
      }
    });

    installMicrophonePermission(session.defaultSession, instanceOrigin);
    // An app on the Desktop that finds Rome closed launches it with this
    // argument, and only wants its own window.
    const launchedByAppShim = process.argv.includes(APP_SHIM_LAUNCH_ARG);
    mainWindow = await openMainWindow(!launchedByAppShim);
    log.info("Main window created");

    setupProtocolHandler({
      ensureMainWindow: async () => {
        if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
        mainWindow = await openMainWindow();
        return mainWindow;
      },
      getDashboardUrl: () => runtime.getDashboardUrl(),
      deferNavigation: macOnboarding.deferNavigation,
      // A deep link only needs the Rome reachable right now. isReady() would
      // trust a cached phase and navigate into an error page if the instance
      // went down since; isServing() checks for real. On a miss, recover — then check
      // again, because ensureReady() swallows its own failures (it sets a
      // "failed" phase and resolves), so returning after it would let the
      // caller navigate into the very dead end this guards against.
      waitForRuntime: async () => {
        if (await runtime.isServing()) return;
        await runtime.ensureReady();
        if (!(await runtime.isServing())) {
          throw new Error("Your Rome did not become reachable.");
        }
      },
    });

    // Windows/Linux cold-start: when the user clicks rome://… while Rome
    // isn't running, the OS launches us with the URL in process.argv (no
    // open-url event, no second-instance event). macOS uses open-url
    // instead and leaves argv clean, so this call is a no-op there.
    consumeProtocolFromArgv(process.argv);

    runtime.on("status", (status: RuntimeStatus) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
          window.webContents.send(
            "runtime:status",
            window === mainWindow && isOnboardingPage(window.webContents.getURL())
              ? macOnboarding.status(status)
              : status,
          );
        }
      }

      if (status.phase === "ready") markRuntimeReady();
      // Launched hidden for an app on the Desktop, Rome still shows itself
      // when it needs the user (sign-in, choosing a Rome) or can't connect.
      if (
        launchedByAppShim &&
        (status.phase === "waiting_for_user" ||
          status.phase === "failed" ||
          (status.phase === "ready" && macOnboarding.isDue())) &&
        mainWindow &&
        !mainWindow.isDestroyed() &&
        !mainWindow.isVisible()
      ) {
        mainWindow.show();
        mainWindow.focus();
      }

      if (status.phase === "ready" && mainWindow && !mainWindow.isDestroyed()) {
        const currentUrl = mainWindow.webContents.getURL();
        if (
          !macOnboarding.isDue() &&
          shouldNavigateToDashboard(currentUrl, runtime.getDashboardUrl())
        ) {
          void loadDashboard(mainWindow, runtime.getDashboardUrl());
        }
      }
    });

    // A dev URL is ready from the start and never reports it.
    if (runtime.isReady()) markRuntimeReady();

    const showMainWindow = async (): Promise<void> => {
      if (isQuitting()) return;
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        // show() even when already visible: it activates the app outright,
        // where focus() alone only asks politely and can leave the window
        // behind the app the user clicked from.
        mainWindow.show();
        mainWindow.focus();
        return;
      }
      mainWindow = await openMainWindow();
    };

    // The open Rome's Settings page, for ⌘, and every other Settings… item.
    // Before a Rome is open, raising the window is the whole job: it shows
    // the welcome guide.
    const openRomeSettings = async (): Promise<void> => {
      await showMainWindow();
      const origin = instanceOrigin();
      if (!origin || !runtime.isReady() || !mainWindow || mainWindow.isDestroyed()) return;
      const path = "/settings";
      if (macOnboarding.deferNavigation(`${origin}${path}`)) return;
      await openPath(mainWindow, origin, path);
    };
    const openSettings = () => {
      openRomeSettings().catch((error) => log.warn(`Could not open Settings (${String(error)})`));
    };

    const romeMenu = createRomeMenu({
      isSignedIn: () => cloudAccount.isSignedIn(),
      listRomes: () => cloudAccount.listInstances(),
      current: () => {
        const instance = controller.activeTarget().instance;
        return instance ? { id: instance.id, name: instance.name } : null;
      },
      romeOpen: () => runtime.isReady(),
      // Checked like a saved target: an origin that is not exact https is refused.
      choose: (rome) => {
        controller.setTarget(
          requireRuntimeTarget({
            kind: "remote",
            instance: { id: rome.id, name: rome.name, origin: rome.origin },
          }),
        );
      },
      showSignIn: () => void showMainWindow(),
      signOut: signOutOfCloud,
      openLogs: () => runtime.openLogs(),
      openComputerUseLogs: openAuditWindow,
      updater: {
        status: () => updateManager.getStatus(),
        // The check only broadcasts a status, so a menu says what it found.
        check: async () => {
          const status = await updateManager.checkForUpdates("manual");
          const { response } = await updateManager.showStatusDialog(updateDialogFor(status));
          if (status.state === "downloaded" && response === RESTART_BUTTON) {
            await updateManager.installUpdate();
          }
        },
        install: async () => {
          await updateManager.installUpdate();
        },
        setAutoCheck: (enabled) => updateManager.setAutoCheck(enabled),
        onChange: (listener) => {
          updateManager.onChange(listener);
        },
      },
      confirm: async (options) => (await showAppDialog(options)).response === 0,
      locale: locale.resolve,
    });

    const applicationMenu = setupApplicationMenu({
      showDashboard: () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.show();
        mainWindow.focus();
        // Before ready the dashboard URL is a placeholder and the window is on
        // onboarding, so raising it is the whole job.
        if (!runtime.isReady() || macOnboarding.isDue()) return;
        const dashboardUrl = runtime.getDashboardUrl();
        if (shouldReturnToDashboard(mainWindow.webContents.getURL(), dashboardUrl)) {
          void loadDashboard(mainWindow, dashboardUrl);
        }
      },
      openSettings,
      romeItems: () => romeMenu.items(),
      onRomeMenuWillShow: () => void romeMenu.refresh(),
    });
    romeMenu.onChange(applicationMenu.rebuild);
    locale.onChange(applicationMenu.rebuild);
    // Signing in or out, and opening a Rome, all show as a new phase: read
    // the account again then.
    let lastPhase: RuntimeStatus["phase"] | null = null;
    runtime.on("status", (status: RuntimeStatus) => {
      applicationMenu.rebuild();
      refreshTray();
      if (status.phase === lastPhase) return;
      lastPhase = status.phase;
      void romeMenu.refresh();
    });

    // Opens a chat of the open Rome in the main window.
    const openChat = async (path: string): Promise<void> => {
      await showMainWindow();
      const origin = instanceOrigin();
      if (!origin || !mainWindow || mainWindow.isDestroyed()) return;
      if (macOnboarding.deferNavigation(`${origin}${path}`)) return;
      await openPath(mainWindow, origin, path);
    };

    // The panel window type is AppKit's, as for the share shortcut.
    quickStart =
      process.platform === "darwin"
        ? setupQuickStart(desktopSettings, {
            origin: instanceOrigin,
            isReady: () => runtime.isReady(),
            showMainWindow,
            openChat,
            // The main window's session, so the box speaks to the Rome as the
            // signed-in person.
            fetch: (url, init) => session.defaultSession.fetch(url, init),
            locale: locale.resolve,
            helperPath: quickStartHelperPath(app.isPackaged),
            logoPath: quickStartLogoPath(app.isPackaged),
            pauseOtherKeys: (paused) => shareShortcut?.setPaused(paused),
            canPick: () => canReadOtherApps(desktopSettings),
          })
        : null;
    // The open Rome's Settings shows the keys as they change, and the tray
    // prints the Point and Chat key.
    const broadcastKey = (channel: string, shortcut: ShortcutState | undefined): void => {
      const origin = instanceOrigin();
      if (!origin || !shortcut) return;
      for (const window of BrowserWindow.getAllWindows()) {
        if (window.isDestroyed() || !window.webContents.getURL().startsWith(`${origin}/`)) continue;
        window.webContents.send(channel, shortcut);
      }
    };
    quickStart?.onChange(() => broadcastKey("quickStart:changed", quickStart?.shortcut()));
    quickStart?.pointChat.onChange(() => {
      broadcastKey("pointChat:changed", quickStart?.pointChat.shortcut());
      refreshTray();
    });

    refreshTray = setupTray({
      showMainWindow,
      openChat,
      chats: () => {
        const origin = instanceOrigin();
        return runtime.isReady() && origin && trayChats?.origin === origin ? trayChats.chats : null;
      },
      count: () => {
        const origin = instanceOrigin();
        return runtime.isReady() && origin && trayCount?.origin === origin ? trayCount.count : null;
      },
      locale,
      pointChat: () => {
        const accelerator = quickStart?.pointChat.shortcut().accelerator;
        return accelerator === undefined
          ? null
          : { accelerator, start: () => quickStart?.togglePick() };
      },
      // A Mac's app menu holds these; elsewhere the window shows no menu bar.
      ...(process.platform === "darwin"
        ? {}
        : {
            appItems: () => [
              { label: trayMessages[locale.resolve()].settings, click: openSettings },
              ...romeMenu.items(),
            ],
            onMenuWillShow: () => void romeMenu.refresh(),
            // The taskbar button carries a dot while anything is unread.
            showCount: (count: string | null) => {
              if (!mainWindow || mainWindow.isDestroyed()) return;
              mainWindow.setOverlayIcon(
                count ? unreadDot() : null,
                count ? trayMessages[locale.resolve()].unread(count) : "",
              );
            },
          }),
    }).refresh;
    romeMenu.onChange(refreshTray);
    setupUpdater();
    // The Rome keeps running in Rome Cloud; quitting only disconnects this
    // computer.
    setupLifecycle({
      onShutdown: async () => {
        try {
          await deviceHost?.stop();
        } finally {
          keepAwake.release();
          audit.close();
          runtime.dispose?.();
        }
      },
    });

    // Enrollment is owned by the dashboard, so desktop startup never waits for
    // an instance token.
    void runtime.ensureReady();
    void device.start();
    void romeMenu.refresh();
    refreshPermissions();

    log.info("Bootstrap complete");
  } catch (err) {
    log.error("Bootstrap failed", err);
    dialog.showErrorBox("Rome can't start", err instanceof Error ? err.message : String(err));
    app.quit();
  }
}

// Chromium opens the debugging endpoint and launches child processes after
// this script runs, so exiting here keeps a packaged build from doing either
// under a launcher's switches.
const refusedSwitches = refusedLaunchSwitches(
  app.isPackaged,
  (name) => app.commandLine.hasSwitch(name),
  process.env,
);
if (refusedSwitches.length > 0) {
  const message = `This build does not start with ${refusedSwitches.join(", ")}`;
  log.error(message);
  dialog.showErrorBox("Rome can't start", `${message}. Remove it and open Rome again.`);
  process.exit(1);
}

registerProtocolClient();

// Windows files notifications and taskbar buttons under this id. The
// installer gives the Start menu shortcut the same one (electron-builder.yml
// appId), so notifications carry Rome's name and icon.
if (process.platform === "win32") app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    if (isQuitting()) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
    // Windows/Linux: rome:// URLs arrive as an extra argv entry on the
    // second-instance launch (the OS routes the link to us, and we forward
    // it to the already-running primary instance).
    consumeProtocolFromArgv(argv);
  });

  app.on("ready", bootstrap);

  app.on("before-quit", () => {
    updateManager.stop();
  });

  // The app lives in the tray on every platform: closing a window only hides
  // it, and the tray's Quit is the way out. Without a listener, Electron would
  // quit once the last window closes.
  app.on("window-all-closed", () => {});

  app.on("activate", () => {
    // After hide-to-tray the window still exists (just hidden), so the
    // "no windows" check alone would leave Dock-click / relaunch dead
    // until the user finds the tray.
    if (isQuitting() || !runtime) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
      return;
    }
    void openMainWindow().then((win) => {
      mainWindow = win;
    });
  });
}
