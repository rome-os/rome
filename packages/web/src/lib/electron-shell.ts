declare global {
  interface Window {
    /** The desktop preload's IPC bridge. Absent in a browser. */
    rome?: unknown;
  }
}

/**
 * Whether this dashboard is being served inside the Mac app's Electron window.
 *
 * Reads the preload's bridge rather than the `is-electron` class that
 * `globals.css` keys off, because the two arrive at different times. The class
 * is added on `DOMContentLoaded`, and Rsbuild emits module scripts, which are
 * also deferred — so a render can precede it. `contextBridge.exposeInMainWorld`
 * runs synchronously before any page script, so this cannot be sampled too
 * early.
 *
 * That distinction only matters where being wrong is expensive. Styling can
 * afford to arrive a frame late; a gate that decides whether to render a
 * control acting on another machine cannot, because it fails open and nothing
 * re-renders when the class appears.
 *
 * Pure-web builds have no preload, so this is `false` there.
 */
export function isElectronShell(): boolean {
  return typeof window !== "undefined" && window.rome !== undefined;
}

type DesktopLocaleSetter = (tag: string | null) => Promise<void>;

function desktopLocaleSetter(): DesktopLocaleSetter | undefined {
  if (!isElectronShell()) return;
  const setter = (window.rome as { setAppLocale?: DesktopLocaleSetter } | null)?.setAppLocale;
  if (typeof setter === "function") return setter;
}

export async function syncDesktopLocale(tag: string | null): Promise<void> {
  try {
    await desktopLocaleSetter()?.(tag);
  } catch {
    // The dashboard still works if its host does not accept locale updates.
  }
}

/**
 * Whether the page may use the microphone where it runs: always in a browser,
 * and in the Mac app only when the app says it gives the microphone to the
 * dashboard. An older app does not.
 */
export function shellAllowsMicrophone(): boolean {
  if (!isElectronShell()) return true;
  return (window.rome as { microphone?: unknown }).microphone === true;
}

/** This computer as a device of the signed-in account, as the Mac app reports it. */
export type DesktopDeviceStatus =
  | { state: "off" }
  | {
      /** `disabled` while Computer use is off, whatever the connection is. */
      state: "disabled" | "connecting" | "connected" | "offline";
      deviceId: string;
      name: string;
      /** The app's Gateway connection. Only an app that always connects reports these three. */
      connection?: "connecting" | "connected" | "offline";
      computerUse?: boolean;
    };

/** The Mac app's device controls, which it offers only to the Rome it opened. */
export interface DesktopDeviceBridge {
  get(): Promise<DesktopDeviceStatus>;
  setEnabled(enabled: boolean): Promise<DesktopDeviceStatus>;
  /** Opens this computer's audit log in the app's local window. Older apps lack it. */
  openAuditLog?(): Promise<void>;
  onStatus(callback: (status: DesktopDeviceStatus) => void): () => void;
}

/** The Mac app's device controls, or null in a browser or an app without them. */
export function desktopDevice(): DesktopDeviceBridge | null {
  if (!isElectronShell()) return null;
  const device = (window.rome as { device?: Partial<DesktopDeviceBridge> }).device;
  return typeof device?.get === "function" &&
    typeof device.setEnabled === "function" &&
    typeof device.onStatus === "function"
    ? (device as DesktopDeviceBridge)
    : null;
}

/** The Mac app's way to put a Rome app on the Desktop as an app of its own. */
export interface DesktopAppsBridge {
  /** Resolves with where the app now is. The Mac app reads its name and icon from this Rome. */
  addToDesktop(appId: string): Promise<{ path: string }>;
}

/** The Mac app's Desktop apps, or null in a browser or an app without them. */
export function desktopApps(): DesktopAppsBridge | null {
  if (!isElectronShell()) return null;
  const apps = (window.rome as { apps?: Partial<DesktopAppsBridge> }).apps;
  return typeof apps?.addToDesktop === "function" ? (apps as DesktopAppsBridge) : null;
}

/**
 * The Mac app's share shortcut: makes its key open this app, beside the
 * pointer, with the text selected in any app. Null in a browser or an app
 * without it. Resolves with the key as macOS prints it.
 */
export function desktopShareShortcut(): ((appId: string) => Promise<{ shortcut: string }>) | null {
  if (!isElectronShell()) return null;
  const apps = (window.rome as { apps?: { useWithShareShortcut?: unknown } }).apps;
  const use = apps?.useWithShareShortcut;
  return typeof use === "function"
    ? (use as (appId: string) => Promise<{ shortcut: string }>)
    : null;
}

/** A folder on this computer that the user picked in the system dialog. */
export interface DesktopPickedFolder {
  path: string;
  home: string;
}

/**
 * The Mac app's system folder dialog for this computer, or null in a browser or
 * an app without it. Resolves null when the user cancels.
 */
export function desktopFolderPicker():
  | ((defaultPath?: string) => Promise<DesktopPickedFolder | null>)
  | null {
  const device = desktopDevice() as { pickFolder?: unknown } | null;
  const pick = device?.pickFolder;
  return typeof pick === "function"
    ? (pick as (defaultPath?: string) => Promise<DesktopPickedFolder | null>)
    : null;
}

/** Why the Mac app refused a key pressed while recording, or why the saved key does not work. */
export type DesktopQuickStartProblem =
  | null
  | { reason: "invalid" }
  | { reason: "reserved"; label: string }
  | { reason: "taken"; label: string };

/** The quick start key as the Mac app holds it. */
export interface DesktopQuickStartShortcut {
  /** Null when the key is off. */
  accelerator: string | null;
  /** The key as macOS prints it, such as ⌥Space; null when off. */
  label: string | null;
  /** False when another app holds the key, so pressing it does nothing. */
  registered: boolean;
  /** True while the Mac app waits for a new key. */
  recording: boolean;
  problem: DesktopQuickStartProblem;
}

/**
 * The Mac app's quick start key, which Settings shows and changes. The app
 * records a new key itself from the keys this page gets, so the page sees
 * none of them while it records, and tells the page what came of it.
 */
export interface DesktopQuickStartShortcutBridge {
  /** Null where the app has no quick start. */
  get(): Promise<DesktopQuickStartShortcut | null>;
  /** Starts or ends recording. */
  record(recording: boolean): Promise<DesktopQuickStartShortcut>;
  turnOff(): Promise<DesktopQuickStartShortcut>;
  onChange(callback: (shortcut: DesktopQuickStartShortcut) => void): () => void;
}

/** The quick start key's bridge, or null in a browser or an app without it. */
export function desktopQuickStartShortcut(): DesktopQuickStartShortcutBridge | null {
  if (!isElectronShell()) return null;
  const bridge = (window.rome as { quickStartShortcut?: Partial<DesktopQuickStartShortcutBridge> })
    .quickStartShortcut;
  return typeof bridge?.get === "function" &&
    typeof bridge.record === "function" &&
    typeof bridge.turnOff === "function" &&
    typeof bridge.onChange === "function"
    ? (bridge as DesktopQuickStartShortcutBridge)
    : null;
}

export type MacPermissionId = "notifications" | "microphone" | "shareSelection" | "computerUse";
export type MacPermissionState = "on" | "off" | "denied" | "waiting" | "unknown";
export type MacPermissions = Record<MacPermissionId, MacPermissionState> & {
  notificationsPreference: boolean;
  notificationsRequested: boolean;
  computerUseDeviceEnabled: boolean;
  /** The helper's Computer Use switch, or null while the helper does not answer. Older apps omit it. */
  computerUseSwitch?: boolean | null;
  /** Whether the helper admits programs other than the Rome app, or null while it does not answer. Older apps omit it. */
  computerUseAllowAnyCaller?: boolean | null;
};

export interface DesktopMacPermissionsBridge {
  getAll(): Promise<MacPermissions>;
  request(id: MacPermissionId): Promise<void>;
  openSystemSettings(id: MacPermissionId): Promise<void>;
  /** Turns the helper's Computer Use switch on or off. Needs a click. Older apps lack it. */
  setComputerUse?(on: boolean): Promise<void>;
  /** Turning it on asks for Touch ID or the login password on the Mac. Needs a click. Older apps lack it. */
  setAllowAnyCaller?(on: boolean): Promise<void>;
  onChange(callback: (status: MacPermissions) => void): () => void;
}

export function desktopMacPermissions(): DesktopMacPermissionsBridge | undefined {
  if (typeof window === "undefined") return;
  return (window.rome as { macPermissions?: DesktopMacPermissionsBridge } | undefined)
    ?.macPermissions;
}
