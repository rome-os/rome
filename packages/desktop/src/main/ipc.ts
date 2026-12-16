import { BrowserWindow, dialog, ipcMain, type MessageBoxOptions } from "electron";
import { z } from "zod";
import { eq } from "drizzle-orm";
import type { CloudInstance } from "@rome-os/libs/native-auth";
import type { CloudAccount } from "./cloud/account";
import type { DeviceStatus } from "./cloud/device-host";
import { createLogger } from "./logger";
import { getDb } from "./db/database";
import { settings } from "./db/schema";
import {
  handleFromAppOrInstance,
  handleFromInstance,
  handleTrusted,
  isInstanceSender,
  isTrustedSender,
} from "./ipc-trust";
import type { AppShims } from "./app-shims";
import type { ShareShortcut } from "./share-shortcut";
import { SHARE_SHORTCUT_LABEL } from "./share-shortcut/state";
import type { QuickStart, ShortcutKey } from "./quick-start";
import { trayChatsSchema, trayCountSchema, type TrayChat } from "./tray-chats";
import { requireAppId } from "./app-shims/identity";
import type { SettingsAccess } from "./app-shims/store";
import type { DesktopLocale } from "./locale";
import type { RuntimeStatus } from "./runtime/provider";
import { enablePromptWords } from "./this-mac-messages";
import type { RuntimeController } from "./runtime/controller";
import { pickFolder } from "./pick-folder";
import { legacyRuntimeDir } from "./runtime/legacy";
import { parseRuntimeTarget, RUNTIME_TARGET_KEY, type RuntimeTarget } from "./runtime/target";

interface IpcHandlerOptions {
  openAuditWindow: () => void;
  cloudAccount: CloudAccount;
  /** The app's language, for the dialogs main shows. */
  locale?: () => DesktopLocale;
  onboardingStatus?(status: RuntimeStatus): RuntimeStatus;
  signOut(): Promise<void>;
  /** Asks, then signs out as the app menu's Log Out… does. True once confirmed. */
  confirmSignOut(): Promise<boolean>;
  /** This computer as a device of the signed-in account. */
  device: {
    status(): DeviceStatus;
    start(): Promise<void>;
    setEnabled(enabled: boolean): Promise<void>;
    /** Keep display on: whether the display stays on while Rome may use this computer. */
    setKeepDisplayOn(on: boolean): void;
  };
  /** Rome apps on this Mac's Desktop; absent where the app can't make them. */
  apps?: AppShims;
  /** The key that sends the selection to an app; absent off macOS. */
  shareShortcut?: ShareShortcut;
  /** The quick start box and Point and Chat, once set up; null off macOS. */
  quickStart?: () => QuickStart | null;
  /**
   * The Mac app's own update, once downloaded: its version, and a restart that
   * installs it. The open Rome's sidebar offers it.
   */
  appUpdate?: { version(): string | null; install(): Promise<void> };
  /** Takes the chats the open Rome's dashboard reports for the tray. */
  /** `count` is the Rome's unread total; undefined from a Rome that sends none. */
  trayChats?: (origin: string, chats: TrayChat[], count: number | undefined) => void;
}

interface CloudState {
  signedIn: boolean;
  cloudOrigin: string;
  activeTarget: RuntimeTarget;
  savedTarget: RuntimeTarget;
  /**
   * The folder a build that ran a private VM left on this computer, or null.
   * The app no longer opens it; the welcome page says where it is.
   */
  legacyRuntimeDir: string | null;
  device: DeviceStatus;
}

function readSetting(key: string): string | null {
  const row = getDb().select().from(settings).where(eq(settings.key, key)).get();
  return row?.value ?? null;
}

function writeSetting(key: string, value: string): void {
  const now = new Date().toISOString();
  getDb()
    .insert(settings)
    .values({ key, value, updatedAt: now })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value, updatedAt: now },
    })
    .run();
}

/** The settings table, for modules that keep their own keys in it. */
export const desktopSettings = {
  read: readSetting,
  write: writeSetting,
  remove(key: string): void {
    getDb().delete(settings).where(eq(settings.key, key)).run();
  },
} satisfies SettingsAccess & { remove(key: string): void };

export function readRuntimeTarget(): RuntimeTarget {
  return parseRuntimeTarget(readSetting(RUNTIME_TARGET_KEY));
}

/** The settings key for the user's choice to let Rome use this computer. */
const DEVICE_ENABLED_KEY = "device.enabled";

const deviceLog = createLogger("device");
const accountLog = createLogger("account");

export function readDeviceEnabled(): boolean {
  const value = readSetting(DEVICE_ENABLED_KEY);
  if (value === null || value === "true") return true;
  if (value !== "false") deviceLog.warn("Invalid device.enabled setting. Computer use is off.");
  return false;
}

export function writeDeviceEnabled(enabled: boolean): void {
  writeSetting(DEVICE_ENABLED_KEY, enabled ? "true" : "false");
}

/** The settings key for Keep display on. Off until the user turns it on. */
const KEEP_DISPLAY_ON_KEY = "device.keepDisplayOn";

export function readKeepDisplayOn(): boolean {
  return readSetting(KEEP_DISPLAY_ON_KEY) === "true";
}

export function writeKeepDisplayOn(on: boolean): void {
  writeSetting(KEEP_DISPLAY_ON_KEY, on ? "true" : "false");
}

export function writeRuntimeTarget(target: RuntimeTarget): void {
  writeSetting(RUNTIME_TARGET_KEY, JSON.stringify(target));
}

export function registerIpcHandlers(
  controller: RuntimeController,
  options: IpcHandlerOptions,
): void {
  const { cloudAccount } = options;
  const runtime = controller.runtime;
  const runtimeStatus = () => {
    const status = runtime.getStatus();
    return options.onboardingStatus?.(status) ?? status;
  };

  // ── Rome Cloud and which Rome to open ──

  const cloudState = async (): Promise<CloudState> => ({
    signedIn: await cloudAccount.isSignedIn(),
    cloudOrigin: cloudAccount.cloudOrigin,
    activeTarget: controller.activeTarget(),
    savedTarget: readRuntimeTarget(),
    legacyRuntimeDir: legacyRuntimeDir(),
    device: options.device.status(),
  });

  handleTrusted("cloud:getState", cloudState);

  // ── This computer as a device ──
  // The open Rome's dashboard reads and changes this too: the dashboard is
  // where the user sees the account's devices.

  const instanceOrigin = (): string | null => controller.activeTarget().instance?.origin ?? null;

  handleFromAppOrInstance("device:get", instanceOrigin, () => options.device.status());

  // Only opens the local window. The log is read there through the `audit:*` channels, which
  // answer the app's own `file:` pages and nothing else.
  handleFromAppOrInstance("device:openAuditLog", instanceOrigin, () => {
    options.openAuditWindow();
  });

  let enablePrompt: Promise<Electron.MessageBoxReturnValue> | null = null;
  handleFromAppOrInstance("device:setEnabled", instanceOrigin, async (event, value) => {
    const enabled = z.boolean().parse(value);
    if (enabled && !isTrustedSender(event)) {
      // A page that could ask again while on or while a prompt is open could wear the person down.
      if (readDeviceEnabled() || enablePrompt) return options.device.status();
      const window = BrowserWindow.fromWebContents(event.sender);
      const words = enablePromptWords(options.locale?.() ?? "en", process.platform);
      const prompt: MessageBoxOptions = {
        type: "question",
        message: words.message,
        detail: words.detail,
        buttons: [words.cancel, words.confirm],
        defaultId: 0,
        cancelId: 0,
      };
      enablePrompt = window ? dialog.showMessageBox(window, prompt) : dialog.showMessageBox(prompt);
      const { response } = await enablePrompt.finally(() => {
        enablePrompt = null;
      });
      if (response !== 1) return options.device.status();
    }
    await options.device.setEnabled(enabled);
    return options.device.status();
  });

  handleFromAppOrInstance("device:setKeepDisplayOn", instanceOrigin, (_event, value) => {
    options.device.setKeepDisplayOn(z.boolean().parse(value));
    return options.device.status();
  });

  // ── The open Rome's session ──
  // The app holds the Rome Cloud sign-in and puts the Rome's session in its
  // window. Rome Cloud's sign-in pages would open inside the window, which holds
  // no browser sign-in to Rome Cloud or its providers, so the Rome's sign-in page
  // asks the app for a new session instead, and its sign-out is the app's.

  handleFromInstance("account:renewSession", instanceOrigin, async () => {
    const instance = controller.activeTarget().instance;
    if (!instance) return false;
    try {
      await cloudAccount.renewSession(instance.id);
      return true;
    } catch (error) {
      accountLog.warn(`Could not renew the session on ${instance.origin} (${String(error)})`);
      // Rome Cloud refused the app's own sign-in, which renewing then forgot.
      if (!(await cloudAccount.isSignedIn())) await options.signOut();
      return false;
    }
  });

  handleFromInstance("account:signOut", instanceOrigin, () => options.confirmSignOut());

  // The dashboard marks this computer in its device list and asks here for a
  // folder on it, so the user browses with the system dialog.
  handleFromAppOrInstance("device:pickFolder", instanceOrigin, (event, defaultPath) =>
    pickFolder(
      (window, dialogOptions) =>
        window
          ? dialog.showOpenDialog(window, dialogOptions)
          : dialog.showOpenDialog(dialogOptions),
      BrowserWindow.fromWebContents(event.sender),
      defaultPath,
    ),
  );

  // The open Rome's dashboard puts one of its apps on the Desktop. The app is
  // read from that Rome, so the page names only which one.
  const dashboardOrigin = (): string | null => {
    if (!runtime.isReady()) return null;
    try {
      return new URL(runtime.getDashboardUrl()).origin;
    } catch {
      return null;
    }
  };

  // ── Quick start and Point and Chat ──
  // The open Rome's Settings shows and changes their keys, under General.
  // Main records a new key itself, from the keys Settings' page gets, and
  // tells the page what came of it on <channel>:changed.

  const quickStart = (): QuickStart => {
    const box = options.quickStart?.();
    if (!box) throw new Error("Quick start is not available on this computer.");
    return box;
  };

  const handleKey = (
    channel: string,
    key: () => Pick<ShortcutKey, "record" | "stopRecording" | "shortcut" | "setShortcut">,
  ) => {
    handleFromInstance(`${channel}:get`, dashboardOrigin, () =>
      options.quickStart?.() ? key().shortcut() : null,
    );
    handleFromInstance(`${channel}:record`, dashboardOrigin, (event, value) => {
      const shortcut = key();
      if (z.boolean().parse(value)) shortcut.record(event.sender);
      else shortcut.stopRecording();
      return shortcut.shortcut();
    });
    handleFromInstance(`${channel}:turnOff`, dashboardOrigin, () => key().setShortcut(null));
  };
  handleKey("quickStart", quickStart);
  handleKey("pointChat", () => quickStart().pointChat);

  const { apps } = options;
  if (apps) {
    ipcMain.handle("apps:addToDesktop", (event, appId) => {
      const origin = dashboardOrigin();
      if (!origin || !isInstanceSender(event, origin)) {
        throw new Error("apps:addToDesktop is not available to this page");
      }
      return apps.addToDesktop(origin, requireAppId(appId));
    });
  }

  // The same page makes one of its apps the one the share shortcut opens.
  const shareShortcut = options.shareShortcut;
  if (shareShortcut) {
    ipcMain.handle("apps:useWithShareShortcut", async (event, appId) => {
      const origin = dashboardOrigin();
      if (!origin || !isInstanceSender(event, origin)) {
        throw new Error("apps:useWithShareShortcut is not available to this page");
      }
      await shareShortcut.use(origin, requireAppId(appId));
      return { shortcut: SHARE_SHORTCUT_LABEL };
    });

    // Settings shows the key and turns it off, whichever Rome's app it opens:
    // the key belongs to the computer, like the quick start key.
    handleFromInstance("apps:shareShortcut", dashboardOrigin, () => {
      const current = shareShortcut.current();
      return current ? { shortcut: SHARE_SHORTCUT_LABEL, app: current.name } : null;
    });
    handleFromInstance("apps:stopShareShortcut", dashboardOrigin, () => shareShortcut.clear());
  }

  // The open Rome's dashboard reports its Concierge chats whenever its chat
  // list changes, and the tray lists them.
  const { trayChats } = options;
  if (trayChats) {
    handleFromInstance("tray:setChats", dashboardOrigin, (_event, value, count) => {
      const origin = dashboardOrigin();
      if (origin) {
        trayChats(origin, trayChatsSchema.parse(value), trayCountSchema.optional().parse(count));
      }
    });
  }

  // The open Rome's sidebar offers the downloaded update beside its own.
  const { appUpdate } = options;
  if (appUpdate) {
    handleFromInstance("appUpdate:get", dashboardOrigin, () => appUpdate.version());
    handleFromInstance("appUpdate:install", dashboardOrigin, () => appUpdate.install());
  }

  let signInAttempt = 0;
  handleTrusted("cloud:signIn", async () => {
    // Browser approval can be superseded before it returns.
    const attempt = ++signInAttempt;
    await cloudAccount.signIn();
    if (attempt !== signInAttempt) return cloudState();
    void options.device.start();
    // The main window moves on to the next step of the guide.
    void runtime.ensureReady();
    return cloudState();
  });

  handleTrusted("cloud:cancelSignIn", () => {
    signInAttempt++;
    cloudAccount.cancelSignIn();
  });

  handleTrusted("cloud:signOut", async () => {
    signInAttempt++;
    await options.signOut();
    return cloudState();
  });

  handleTrusted("cloud:listInstances", (): Promise<CloudInstance[]> => {
    return cloudAccount.listInstances();
  });

  handleTrusted("runtime:chooseInstance", async (_event, value) => {
    const instanceId = z.string().min(1).parse(value);
    await controller.chooseInstance(instanceId);
    return runtimeStatus();
  });

  // ── Runtime ──

  handleTrusted("runtime:getStatus", () => {
    return runtimeStatus();
  });

  handleTrusted("runtime:ensureReady", async () => {
    await runtime.ensureReady();
    return runtimeStatus();
  });

  handleTrusted("runtime:openCloud", async () => {
    await runtime.openCloud();
  });
}
