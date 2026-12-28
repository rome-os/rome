import { contextBridge, ipcRenderer } from "electron";
import type { DesktopLocale } from "../main/locale";
import type { MacSetupAction } from "../main/mac-onboarding";
import type { MacPermissionId, MacPermissions } from "../main/mac-permissions";
import { MAC_PERMISSION_PAGE_ARGUMENT } from "../mac-permissions-bridge";

// The welcome guide's last step, This Mac or This PC, is on these platforms.
const thisComputerStep = process.platform === "darwin" || process.platform === "win32";

const onboardingPage =
  thisComputerStep &&
  process.isMainFrame &&
  location.protocol === "file:" &&
  process.argv.includes(MAC_PERMISSION_PAGE_ARGUMENT + location.href);

// Keep `window.rome.macPermissions` absent on non-instance pages so only the active Rome shows This Mac.
// The window can choose a Rome after launch, so main supplies the current origin check.
const permissionDashboard =
  process.platform === "darwin" &&
  process.isMainFrame &&
  (location.protocol === "https:" || location.protocol === "http:") &&
  ipcRenderer.sendSync("macPermissions:isDashboard") === true;

function requireDashboardUserClick(): Promise<never> | undefined {
  if (!onboardingPage && !globalThis.navigator?.userActivation?.isActive) {
    return Promise.reject(new Error("A user click is required to change Mac permissions"));
  }
}

const macPermissions = {
  getAll: (): Promise<MacPermissions> => ipcRenderer.invoke("macPermissions:getAll"),
  request: (id: MacPermissionId): Promise<void> =>
    requireDashboardUserClick() ?? ipcRenderer.invoke("macPermissions:request", id),
  openSystemSettings: (id: MacPermissionId): Promise<void> =>
    requireDashboardUserClick() ?? ipcRenderer.invoke("macPermissions:openSystemSettings", id),
  onChange: (callback: (status: MacPermissions) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: MacPermissions) =>
      callback(status);
    ipcRenderer.on("macPermissions:changed", listener);
    return () => ipcRenderer.removeListener("macPermissions:changed", listener);
  },
};

/**
 * This computer as a device of the signed-in account. The open Rome's
 * dashboard gets this too; main answers only that origin and the app's pages.
 */
const device = {
  get: (): Promise<DeviceStatus> => ipcRenderer.invoke("device:get"),
  setEnabled: (enabled: boolean): Promise<DeviceStatus> =>
    ipcRenderer.invoke("device:setEnabled", enabled),
  /** Keep display on. Only a click changes it, since it keeps the screen from locking. */
  setKeepDisplayOn: (on: boolean): Promise<DeviceStatus> =>
    requireDashboardUserClick() ?? ipcRenderer.invoke("device:setKeepDisplayOn", on),
  /** A folder on this computer from the system dialog, or null when the user cancels. */
  pickFolder: (defaultPath?: string): Promise<{ path: string; home: string } | null> =>
    ipcRenderer.invoke("device:pickFolder", defaultPath),
  /** Opens this computer's audit log in the app's own window. Returns nothing from the log. */
  openAuditLog: (): Promise<void> => ipcRenderer.invoke("device:openAuditLog"),
  onStatus: (callback: (status: DeviceStatus) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, status: DeviceStatus) => callback(status);
    ipcRenderer.on("device:status", listener);
    return () => ipcRenderer.removeListener("device:status", listener);
  },
};

/**
 * Rome apps on this Mac's Desktop. The open Rome's dashboard puts one there by
 * id; main reads its name, page and icon from that Rome.
 */
const apps = {
  addToDesktop: (appId: string): Promise<{ path: string }> =>
    ipcRenderer.invoke("apps:addToDesktop", appId),
  /** Makes the share shortcut open this app with the selected text. Resolves with the key. */
  useWithShareShortcut: (appId: string): Promise<{ shortcut: string }> =>
    ipcRenderer.invoke("apps:useWithShareShortcut", appId),
  /** The share shortcut's key and the name of the app it opens, or null while it is off. */
  shareShortcut: (): Promise<{ shortcut: string; app: string } | null> =>
    ipcRenderer.invoke("apps:shareShortcut"),
  /** Turns the share shortcut off, whichever app it opens. */
  stopShareShortcut: (): Promise<void> => ipcRenderer.invoke("apps:stopShareShortcut"),
};

/**
 * The menu bar icon, which lists the open Rome's Concierge chats with their unread
 * counts, and shows `unreadTotal`, the Rome's own sum, beside it and on the Dock.
 */
const tray = {
  setChats: (chats: unknown, unreadTotal?: unknown): Promise<void> =>
    ipcRenderer.invoke("tray:setChats", chats, unreadTotal),
};

/**
 * The app's downloaded update, for the open Rome's sidebar. Main answers only
 * that Rome's top frame. Installing restarts the app, so only a click asks.
 */
const appUpdate = {
  /** The version waiting for a restart, or null. */
  get: (): Promise<string | null> => ipcRenderer.invoke("appUpdate:get"),
  install: (): Promise<void> =>
    requireDashboardUserClick() ?? ipcRenderer.invoke("appUpdate:install"),
  onChange: (callback: (version: string | null) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, version: string | null) =>
      callback(version);
    ipcRenderer.on("appUpdate:changed", listener);
    return () => ipcRenderer.removeListener("appUpdate:changed", listener);
  },
};

/**
 * One of the Mac app's keys, for the open Rome's Settings. Main answers only
 * that Rome's top frame. `get` is null where the app has no such key.
 */
const shortcutBridge = (channel: "quickStart" | "pointChat") => ({
  get: (): Promise<ShortcutState | null> => ipcRenderer.invoke(`${channel}:get`),
  /**
   * Starts or ends recording. While it records, main takes the keys pressed in
   * this page as the new key, and the page gets none of them.
   */
  record: (recording: boolean): Promise<ShortcutState> =>
    ipcRenderer.invoke(`${channel}:record`, recording),
  turnOff: (): Promise<ShortcutState> => ipcRenderer.invoke(`${channel}:turnOff`),
  onChange: (callback: (shortcut: ShortcutState) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, shortcut: ShortcutState) =>
      callback(shortcut);
    ipcRenderer.on(`${channel}:changed`, listener);
    return () => ipcRenderer.removeListener(`${channel}:changed`, listener);
  },
});
const quickStartShortcut = shortcutBridge("quickStart");
const pointChatShortcut = shortcutBridge("pointChat");

/**
 * This computer's local audit log, for the app's own audit window. Never part of what
 * other pages get below: main also refuses these channels to any page that is not `file:`.
 */
const audit = {
  getLocale: (): Promise<DesktopLocale> => ipcRenderer.invoke("audit:locale"),
  onLocaleChange: (callback: (locale: DesktopLocale) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, locale: DesktopLocale) => callback(locale);
    ipcRenderer.on("audit:localeChanged", listener);
    return () => ipcRenderer.removeListener("audit:localeChanged", listener);
  },
  status: (): Promise<unknown> => ipcRenderer.invoke("audit:status"),
  list: (query?: unknown): Promise<unknown> => ipcRenderer.invoke("audit:list", query),
  get: (seq: number): Promise<unknown> => ipcRenderer.invoke("audit:get", seq),
  counts: (): Promise<unknown> => ipcRenderer.invoke("audit:counts"),
  stats: (since: number, until: number, bucketMs: number): Promise<unknown> =>
    ipcRenderer.invoke("audit:stats", since, until, bucketMs),
  content: (seq: number, name: string): Promise<unknown> =>
    ipcRenderer.invoke("audit:content", seq, name),
  reveal: (): Promise<void> => ipcRenderer.invoke("audit:reveal"),
};

/** The window for the open Rome's chat pictures. Main checks what it is given. */
const pictures = {
  open: (view: unknown): Promise<void> => ipcRenderer.invoke("pictures:open", view),
};

/**
 * The open Rome's session, which the app holds. Main answers only that Rome's
 * top frame. Signing out ends the app's Rome Cloud sign-in, so only a click asks.
 */
const account = {
  /** A new session in place of one the Rome no longer accepts. True once it is in. */
  renewSession: (): Promise<boolean> => ipcRenderer.invoke("account:renewSession"),
  /** Asks, then signs out of Rome Cloud. True once confirmed. */
  signOut: (): Promise<boolean> =>
    requireDashboardUserClick() ?? ipcRenderer.invoke("account:signOut"),
};

/**
 * Exposed API for renderer processes.
 * Accessed via `window.rome` in the renderer.
 */
const api = {
  device,
  audit,

  locale: {
    get: (): Promise<DesktopLocale> => ipcRenderer.invoke("locale:get"),
    set: (locale: DesktopLocale | null): Promise<void> => ipcRenderer.invoke("locale:set", locale),
  },
  ...(onboardingPage
    ? {
        onboarding: {
          completeMacSetup: (action: MacSetupAction): Promise<void> =>
            ipcRenderer.invoke("onboarding:completeMacSetup", action),
        },
        // Only a Mac asks the system for permissions on that step.
        ...(process.platform === "darwin" ? { macPermissions } : {}),
      }
    : {}),

  cloud: {
    getState: (): Promise<CloudState> => ipcRenderer.invoke("cloud:getState"),
    signIn: (): Promise<CloudState> => ipcRenderer.invoke("cloud:signIn"),
    cancelSignIn: (): Promise<void> => ipcRenderer.invoke("cloud:cancelSignIn"),
    signOut: (): Promise<CloudState> => ipcRenderer.invoke("cloud:signOut"),
    listInstances: (): Promise<CloudInstance[]> => ipcRenderer.invoke("cloud:listInstances"),
  },

  runtime: {
    getStatus: (): Promise<RuntimeStatus> => ipcRenderer.invoke("runtime:getStatus"),
    chooseInstance: (instanceId: string): Promise<RuntimeStatus> =>
      ipcRenderer.invoke("runtime:chooseInstance", instanceId),
    ensureReady: (): Promise<RuntimeStatus> => ipcRenderer.invoke("runtime:ensureReady"),
    openCloud: (): Promise<void> => ipcRenderer.invoke("runtime:openCloud"),
  },

  on: (channel: string, callback: (...args: unknown[]) => void) => {
    const validChannels = [
      "runtime:status",
      "device:status",
      "locale:changed",
      ...(onboardingPage && process.platform === "darwin" ? ["macPermissions:changed"] : []),
    ];
    if (validChannels.includes(channel)) {
      const listener = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => callback(...args);
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    }
    return () => {};
  },
};

// The app's own pages load from file: and get the whole bridge. Anything else
// in the main window is the dashboard, possibly a Rome on the internet, or a
// sign-in page. It gets the marker that says "inside the Mac app" (see
// `isElectronShell` in the dashboard) and the device bridge, which main answers
// only for the Rome this launch opened. Main refuses everything else.
// `microphone` tells the dashboard this app gives it the microphone for voice
// input; an older app does not, and the dashboard then hides the control.
// `apps` is macOS only, where an app can sit on the Desktop as its own app,
// and so are `quickStartShortcut` and `pointChatShortcut`, which Settings uses
// to change those keys. `tray`, which the dashboard keeps up to date with its
// chats, `pictures`, which opens a chat's pictures in a window, and
// `appUpdate`, which its sidebar offers once the app's own update is
// downloaded, are on every platform.
contextBridge.exposeInMainWorld(
  "rome",
  location.protocol === "file:"
    ? api
    : {
        device,
        microphone: true,
        setAppLocale: (locale: string | null): Promise<void> =>
          ipcRenderer.invoke("locale:setAppPreference", locale),
        account,
        tray,
        pictures,
        appUpdate,
        ...(process.platform === "darwin" ? { apps, quickStartShortcut, pointChatShortcut } : {}),
        ...(permissionDashboard ? { macPermissions } : {}),
      },
);

// Tag the document so the web app can conditionally apply
// Electron-shell-only styles (drag regions, traffic-light insets) without
// affecting the pure-web build. Acts as a poor-man's media query: web users
// never see the class, so rules scoped to `html.is-electron` are a no-op there.
function applyShellHints(): void {
  const root = document.documentElement;
  root.classList.add("is-electron");
  root.classList.add(`platform-${process.platform}`);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", applyShellHints, { once: true });
} else {
  applyShellHints();
}

interface ShortcutState {
  accelerator: string | null;
  label: string | null;
  registered: boolean;
  recording: boolean;
  problem:
    | null
    | { reason: "invalid" }
    | { reason: "reserved"; label: string }
    | { reason: "taken"; label: string };
}

interface RuntimeStatus {
  phase: string;
  title: string;
  detail: string;
  primaryAction: string;
  dashboardUrl: string;
  lastError: string | null;
  macSetup?: true;
}

interface RuntimeTarget {
  kind: "remote";
  instance: { id: string; name: string; origin: string } | null;
}

type DeviceStatus =
  | { state: "off" }
  | {
      /** `disabled` while Computer use is off, whatever the connection is. */
      state: "disabled" | "connecting" | "connected" | "offline";
      deviceId: string;
      name: string;
      connection: "connecting" | "connected" | "offline";
      computerUse: boolean;
    };

interface CloudState {
  signedIn: boolean;
  cloudOrigin: string;
  activeTarget: RuntimeTarget;
  savedTarget: RuntimeTarget;
  legacyRuntimeDir: string | null;
  device: DeviceStatus;
}

interface CloudInstance {
  id: string;
  name: string;
  slug: string;
  origin: string;
  status: string;
}
