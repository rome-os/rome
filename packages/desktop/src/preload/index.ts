import { contextBridge, ipcRenderer } from "electron";
import type { DesktopLocale } from "../main/locale";
import type { MacSetupAction } from "../main/mac-onboarding";
import type { MacPermissionId, MacPermissions } from "../main/mac-permissions";
import { MAC_PERMISSION_PAGE_ARGUMENT } from "../mac-permissions-bridge";

const onboardingPage =
  process.platform === "darwin" &&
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
  /** Turns the helper's Computer Use switch on or off. On installs and starts the helper. */
  setComputerUse: (on: boolean): Promise<void> =>
    requireDashboardUserClick() ?? ipcRenderer.invoke("macPermissions:setComputerUse", on),
  /** Turning Allow any caller on asks for Touch ID or the login password, in the helper. */
  setAllowAnyCaller: (on: boolean): Promise<void> =>
    requireDashboardUserClick() ?? ipcRenderer.invoke("macPermissions:setAllowAnyCaller", on),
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
};

/**
 * The quick start key, for the open Rome's Settings. Main answers only that
 * Rome's top frame. `get` is null where the app has no quick start.
 */
const quickStartShortcut = {
  get: (): Promise<QuickStartShortcut | null> => ipcRenderer.invoke("quickStart:get"),
  /**
   * Starts or ends recording. While it records, main takes the keys pressed in
   * this page as the new key, and the page gets none of them.
   */
  record: (recording: boolean): Promise<QuickStartShortcut> =>
    ipcRenderer.invoke("quickStart:record", recording),
  turnOff: (): Promise<QuickStartShortcut> => ipcRenderer.invoke("quickStart:turnOff"),
  onChange: (callback: (shortcut: QuickStartShortcut) => void): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, shortcut: QuickStartShortcut) =>
      callback(shortcut);
    ipcRenderer.on("quickStart:changed", listener);
    return () => ipcRenderer.removeListener("quickStart:changed", listener);
  },
};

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

/**
 * Exposed API for renderer processes.
 * Accessed via `window.rome` in the renderer.
 */
const api = {
  device,
  audit,

  locale: {
    get: (): Promise<DesktopLocale> => ipcRenderer.invoke("locale:get"),
  },
  ...(onboardingPage
    ? {
        onboarding: {
          completeMacSetup: (action: MacSetupAction): Promise<void> =>
            ipcRenderer.invoke("onboarding:completeMacSetup", action),
        },
        macPermissions,
      }
    : {}),

  settings: {
    get: (key: string): Promise<string | null> => ipcRenderer.invoke("settings:get", key),
    set: (key: string, value: string): Promise<void> =>
      ipcRenderer.invoke("settings:set", key, value),
    openWindow: (): Promise<void> => ipcRenderer.invoke("settings:openWindow"),
  },

  cloud: {
    getState: (): Promise<CloudState> => ipcRenderer.invoke("cloud:getState"),
    signIn: (): Promise<CloudState> => ipcRenderer.invoke("cloud:signIn"),
    cancelSignIn: (): Promise<void> => ipcRenderer.invoke("cloud:cancelSignIn"),
    signOut: (): Promise<CloudState> => ipcRenderer.invoke("cloud:signOut"),
    listInstances: (): Promise<CloudInstance[]> => ipcRenderer.invoke("cloud:listInstances"),
  },

  runtime: {
    getStatus: (): Promise<RuntimeStatus> => ipcRenderer.invoke("runtime:getStatus"),
    setTarget: (target: RuntimeTarget): Promise<"switched" | "relaunching"> =>
      ipcRenderer.invoke("runtime:setTarget", target),
    chooseInstance: (instanceId: string): Promise<RuntimeStatus> =>
      ipcRenderer.invoke("runtime:chooseInstance", instanceId),
    ensureReady: (): Promise<RuntimeStatus> => ipcRenderer.invoke("runtime:ensureReady"),
    openCloud: (): Promise<void> => ipcRenderer.invoke("runtime:openCloud"),
    openLogs: (): Promise<void> => ipcRenderer.invoke("runtime:openLogs"),
  },

  updater: {
    getStatus: (): Promise<UpdateStatus> => ipcRenderer.invoke("updater:getStatus"),
    check: (): Promise<UpdateStatus> => ipcRenderer.invoke("updater:check"),
    download: (): Promise<UpdateStatus> => ipcRenderer.invoke("updater:download"),
    install: (): Promise<UpdateStatus> => ipcRenderer.invoke("updater:install"),
    setAutoUpdateEnabled: (enabled: boolean): Promise<UpdateStatus> =>
      ipcRenderer.invoke("updater:setAutoUpdateEnabled", enabled),
  },

  // One-way on purpose: the pill never needs an answer, and the main process
  // owns all window geometry — the page only reports gestures.
  pill: {
    setSize: (width: number, height: number): void =>
      ipcRenderer.send("pill:setSize", width, height),
    click: (): void => ipcRenderer.send("pill:click"),
    dragStart: (grabX: number, grabY: number): void =>
      ipcRenderer.send("pill:dragStart", grabX, grabY),
    dragMove: (): void => ipcRenderer.send("pill:dragMove"),
    dragEnd: (): void => ipcRenderer.send("pill:dragEnd"),
    contextMenu: (): void => ipcRenderer.send("pill:contextMenu"),
  },

  on: (channel: string, callback: (...args: unknown[]) => void) => {
    const validChannels = [
      "updater:status",
      "runtime:status",
      "device:status",
      "locale:changed",
      ...(onboardingPage ? ["macPermissions:changed"] : []),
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
// and so is `quickStartShortcut`, which Settings uses to change the quick start key.
contextBridge.exposeInMainWorld(
  "rome",
  location.protocol === "file:"
    ? api
    : {
        device,
        microphone: true,
        setAppLocale: (locale: string | null): Promise<void> =>
          ipcRenderer.invoke("locale:setAppPreference", locale),
        ...(process.platform === "darwin" ? { apps, quickStartShortcut } : {}),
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

interface QuickStartShortcut {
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

interface UpdateStatus {
  state:
    | "idle"
    | "checking"
    | "available"
    | "not-available"
    | "downloading"
    | "downloaded"
    | "error";
  autoUpdateEnabled: boolean;
  currentVersion: string;
  updateVersion: string | null;
  lastCheckedAt: string | null;
  message: string;
  error: string | null;
  progress: {
    percent: number;
    transferred: number;
    total: number;
    bytesPerSecond: number;
  } | null;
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
