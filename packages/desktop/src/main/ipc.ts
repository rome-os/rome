import { BrowserWindow, dialog, ipcMain } from "electron";
import { z } from "zod";
import { eq } from "drizzle-orm";
import type { CloudInstance } from "@rome-os/libs/native-auth";
import type { CloudAccount } from "./cloud/account";
import type { DeviceStatus } from "./cloud/device-host";
import { getDb } from "./db/database";
import { settings } from "./db/schema";
import {
  handleFromAppOrInstance,
  handleFromInstance,
  handleTrusted,
  isInstanceSender,
} from "./ipc-trust";
import type { AppShims } from "./app-shims";
import type { ShareShortcut } from "./share-shortcut";
import { SHARE_SHORTCUT_LABEL } from "./share-shortcut/state";
import type { QuickStart } from "./quick-start";
import { acceleratorFor, acceleratorLabel } from "./quick-start/state";
import { requireAppId } from "./app-shims/identity";
import type { SettingsAccess } from "./app-shims/store";
import type { RuntimeController } from "./runtime/controller";
import { pickFolder } from "./pick-folder";
import { legacyRuntimeDir } from "./runtime/legacy";
import {
  parseRuntimeTarget,
  RUNTIME_TARGET_KEY,
  requireRuntimeTarget,
  type RuntimeTarget,
} from "./runtime/target";

interface IpcHandlerOptions {
  openSettingsWindow: () => void;
  openAuditWindow: () => void;
  cloudAccount: CloudAccount;
  signOut(): Promise<void>;
  /** This computer as a device of the signed-in account. */
  device: {
    status(): DeviceStatus;
    start(): Promise<void>;
    setEnabled(enabled: boolean): Promise<void>;
  };
  /** Rome apps on this Mac's Desktop; absent where the app can't make them. */
  apps?: AppShims;
  /** The key that sends the selection to an app; absent off macOS. */
  shareShortcut?: ShareShortcut;
  /** The quick start box, once it is set up; null off macOS. */
  quickStart?: () => QuickStart | null;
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

/** A key pressed in Settings for the quick start key, or null to turn the key off. */
const keyPressSchema = z
  .object({
    code: z.string().min(1).max(32),
    meta: z.boolean(),
    ctrl: z.boolean(),
    alt: z.boolean(),
    shift: z.boolean(),
  })
  .nullable();

const settingsGetSchema = z.tuple([z.string().min(1)]);
const settingsSetSchema = z.tuple([z.string().min(1), z.string()]);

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
export const desktopSettings: SettingsAccess = { read: readSetting, write: writeSetting };

export function readRuntimeTarget(): RuntimeTarget {
  return parseRuntimeTarget(readSetting(RUNTIME_TARGET_KEY));
}

/** The settings key for the user's choice to let Rome use this computer. */
const DEVICE_ENABLED_KEY = "device.enabled";

/** On unless the user turned it off. */
export function readDeviceEnabled(): boolean {
  return readSetting(DEVICE_ENABLED_KEY) !== "false";
}

export function writeDeviceEnabled(enabled: boolean): void {
  writeSetting(DEVICE_ENABLED_KEY, enabled ? "true" : "false");
}

/**
 * The settings key for the user's choice to show Rome Cloud's notifications. The app's own
 * Settings page changes it through `settings:set`, which only `file:` pages may call. The
 * Rome's dashboard has no way to read or change it.
 */
const NOTIFICATIONS_ENABLED_KEY = "notifications.enabled";

/** On unless the user turned it off. */
export function readNotificationsEnabled(): boolean {
  return readSetting(NOTIFICATIONS_ENABLED_KEY) !== "false";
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

  // ── Settings ──

  handleTrusted("settings:get", (_event, ...args) => {
    const [key] = settingsGetSchema.parse(args);
    return readSetting(key);
  });

  handleTrusted("settings:set", (_event, ...args) => {
    const [key, value] = settingsSetSchema.parse(args);
    writeSetting(key, value);
  });

  handleTrusted("settings:openWindow", () => {
    options.openSettingsWindow();
  });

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

  handleFromAppOrInstance("device:setEnabled", instanceOrigin, async (_event, value) => {
    await options.device.setEnabled(z.boolean().parse(value));
    return options.device.status();
  });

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

  // ── Quick start ──
  // The open Rome's Settings shows and changes the key, under General. A key
  // that can't be used is refused with the reason, and the old key stays.

  const quickStart = (): QuickStart => {
    const box = options.quickStart?.();
    if (!box) throw new Error("Quick start is not available on this computer.");
    return box;
  };

  handleFromInstance(
    "quickStart:get",
    dashboardOrigin,
    () => options.quickStart?.()?.shortcut() ?? null,
  );

  handleFromInstance("quickStart:set", dashboardOrigin, (_event, value) => {
    const box = quickStart();
    const press = keyPressSchema.parse(value);
    const accelerator = press ? acceleratorFor(press) : null;
    if (press && !accelerator) {
      // A refused key ends the recording too, so the old key works again.
      box.setRecording(false);
      return { shortcut: box.shortcut(), refused: { reason: "needs-modifier" } };
    }
    try {
      return { shortcut: box.setShortcut(accelerator), refused: null };
    } catch {
      return {
        shortcut: box.shortcut(),
        refused: { reason: "taken", label: accelerator ? acceleratorLabel(accelerator) : "" },
      };
    }
  });

  handleFromInstance("quickStart:record", dashboardOrigin, (_event, value) => {
    quickStart().setRecording(z.boolean().parse(value));
  });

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
  }

  handleTrusted("cloud:signIn", async () => {
    await cloudAccount.signIn();
    void options.device.start();
    return cloudState();
  });

  handleTrusted("cloud:cancelSignIn", () => {
    cloudAccount.cancelSignIn();
  });

  handleTrusted("cloud:signOut", async () => {
    await options.signOut();
    return cloudState();
  });

  handleTrusted("cloud:listInstances", (): Promise<CloudInstance[]> => {
    return cloudAccount.listInstances();
  });

  // Returns whether the change applied in place or the app is relaunching.
  handleTrusted("runtime:setTarget", (_event, value) => {
    return controller.setTarget(requireRuntimeTarget(value));
  });

  handleTrusted("runtime:chooseInstance", async (_event, value) => {
    const instanceId = z.string().min(1).parse(value);
    await controller.chooseInstance(instanceId);
    return runtime.getStatus();
  });

  // ── Runtime ──

  handleTrusted("runtime:getStatus", () => {
    return runtime.getStatus();
  });

  handleTrusted("runtime:ensureReady", async () => {
    await runtime.ensureReady();
    return runtime.getStatus();
  });

  handleTrusted("runtime:openCloud", async () => {
    await runtime.openCloud();
  });

  handleTrusted("runtime:openLogs", async () => {
    await runtime.openLogs();
  });
}
