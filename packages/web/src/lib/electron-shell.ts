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

/**
 * The i18n context for words that name the computer the desktop app runs on:
 * "windows" in the Windows app, which says "this PC" and "Rome for Windows"
 * where the Mac app says "this Mac" and "Rome for Mac". Undefined elsewhere,
 * which reads the Mac words.
 */
export function desktopPlatformContext(): "windows" | undefined {
  if (!isElectronShell() || typeof navigator === "undefined") return undefined;
  return /^win/i.test(navigator.platform) ? "windows" : undefined;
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
      /** Keep display on. Older apps leave it out and have no such choice. */
      keepDisplayOn?: boolean;
    };

/** The Mac app's device controls, which it offers only to the Rome it opened. */
export interface DesktopDeviceBridge {
  get(): Promise<DesktopDeviceStatus>;
  setEnabled(enabled: boolean): Promise<DesktopDeviceStatus>;
  /** Keeps the display on while Rome may use this computer. Older apps lack it. */
  setKeepDisplayOn?(on: boolean): Promise<DesktopDeviceStatus>;
  /** Opens this computer's audit log in the app's local window. Older apps lack it. */
  openAuditLog?(): Promise<void>;
  onStatus(callback: (status: DesktopDeviceStatus) => void): () => void;
}

/**
 * The Rome session, which the Mac app holds: it signs in to Rome Cloud and puts
 * this Rome's session in its window. Rome Cloud's sign-in pages would open
 * inside that window, which holds no browser sign-in, so the page asks the app.
 */
export interface DesktopAccountBridge {
  /** A new session in place of one this Rome no longer accepts. True once it is in. */
  renewSession(): Promise<boolean>;
  /** Asks, then signs the app out of Rome Cloud. True once confirmed; the app then restarts. */
  signOut(): Promise<boolean>;
}

/** The Mac app's hold on this Rome's session, or null in a browser or an app without it. */
export function desktopAccount(): DesktopAccountBridge | null {
  if (!isElectronShell()) return null;
  const account = (window.rome as { account?: Partial<DesktopAccountBridge> }).account;
  return typeof account?.renewSession === "function" && typeof account.signOut === "function"
    ? (account as DesktopAccountBridge)
    : null;
}

/** The Mac app's own update, which its open Rome's sidebar offers once downloaded. */
export interface DesktopAppUpdateBridge {
  /** The version waiting for a restart, or null. */
  get(): Promise<string | null>;
  /** Restarts the app to install it. */
  install(): Promise<void>;
  onChange(callback: (version: string | null) => void): () => void;
}

/** The Mac app's update, or null in a browser or an app without it. */
export function desktopAppUpdate(): DesktopAppUpdateBridge | null {
  if (!isElectronShell()) return null;
  const bridge = (window.rome as { appUpdate?: Partial<DesktopAppUpdateBridge> }).appUpdate;
  return typeof bridge?.get === "function" &&
    typeof bridge.install === "function" &&
    typeof bridge.onChange === "function"
    ? (bridge as DesktopAppUpdateBridge)
    : null;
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

/** What the desktop app's picture window shows. */
export interface DesktopPictures {
  /** Each picture's address, relative to this Rome or absolute. */
  pictures: { src: string; alt: string }[];
  /** The place in `pictures` of the one to show first. */
  index: number;
  /** This page's look, which the window takes on. */
  dark: boolean;
  theme: string;
}

/** The desktop app's window for a chat's pictures, apart from the chat. */
export interface DesktopPicturesBridge {
  /** Shows the pictures in it. Rejects when it cannot, such as a picture only this page can read. */
  open(view: DesktopPictures): Promise<void>;
}

/** The picture window, or null in a browser or a desktop app without it. */
export function desktopPictures(): DesktopPicturesBridge | null {
  if (!isElectronShell()) return null;
  const bridge = (window.rome as { pictures?: Partial<DesktopPicturesBridge> }).pictures;
  return typeof bridge?.open === "function" ? (bridge as DesktopPicturesBridge) : null;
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

/** The Mac app's share shortcut while it is on: its key and the name of the app it opens. */
export interface DesktopShareShortcut {
  shortcut: string;
  app: string;
}

/** Settings' view of the share shortcut. The key belongs to the computer, whichever Rome's app it opens. */
export interface DesktopShareShortcutBridge {
  /** Null while the key is off. */
  get(): Promise<DesktopShareShortcut | null>;
  /** Turns the key off. */
  stop(): Promise<void>;
}

/** The share shortcut's bridge, or null in a browser or a Mac app without it. */
export function desktopShareShortcutBridge(): DesktopShareShortcutBridge | null {
  if (!isElectronShell()) return null;
  const apps = (window.rome as { apps?: { shareShortcut?: unknown; stopShareShortcut?: unknown } })
    .apps;
  const get = apps?.shareShortcut;
  const stop = apps?.stopShareShortcut;
  return typeof get === "function" && typeof stop === "function"
    ? {
        get: get as () => Promise<DesktopShareShortcut | null>,
        stop: stop as () => Promise<void>,
      }
    : null;
}

/** A Concierge chat as the Mac app's menu bar icon lists it. */
export interface DesktopTrayChat {
  id: string;
  /** The label the chat list shows for it. */
  name: string;
  main: boolean;
  unread: number;
  pinnedAt: string | null;
  activityAt: string | null;
}

/**
 * The Mac app's menu bar icon, which lists this Rome's Concierge chats with their
 * unread counts and shows `unreadTotal`, this Rome's own sum, beside it and on the
 * Dock. An older Mac app takes the chats alone and adds them up itself.
 */
export interface DesktopTrayBridge {
  setChats(chats: DesktopTrayChat[], unreadTotal?: number): Promise<void>;
}

/** The menu bar icon, or null in a browser or a Mac app without it. */
export function desktopTray(): DesktopTrayBridge | null {
  if (!isElectronShell()) return null;
  const tray = (window.rome as { tray?: Partial<DesktopTrayBridge> }).tray;
  return typeof tray?.setChats === "function" ? (tray as DesktopTrayBridge) : null;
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

/** The bridge to one of the Mac app's keys named `name` on `window.rome`, or null where it has none. */
function desktopShortcutBridge(name: string): DesktopQuickStartShortcutBridge | null {
  if (!isElectronShell()) return null;
  const bridge = (
    window.rome as Record<string, Partial<DesktopQuickStartShortcutBridge> | undefined>
  )[name];
  return typeof bridge?.get === "function" &&
    typeof bridge.record === "function" &&
    typeof bridge.turnOff === "function" &&
    typeof bridge.onChange === "function"
    ? (bridge as DesktopQuickStartShortcutBridge)
    : null;
}

/** The quick start key's bridge, or null in a browser or an app without it. */
export function desktopQuickStartShortcut(): DesktopQuickStartShortcutBridge | null {
  return desktopShortcutBridge("quickStartShortcut");
}

/**
 * The Point and Chat key's bridge, which works as the quick start key's. Null
 * in a browser or a Mac app without Point and Chat.
 */
export function desktopPointChatShortcut(): DesktopQuickStartShortcutBridge | null {
  return desktopShortcutBridge("pointChatShortcut");
}

export type MacPermissionId = "notifications" | "microphone" | "shareSelection" | "computerUse";
export type MacPermissionState = "on" | "off" | "denied" | "waiting" | "unknown";
export type MacPermissions = Record<MacPermissionId, MacPermissionState> & {
  notificationsPreference: boolean;
  notificationsRequested: boolean;
  computerUseDeviceEnabled: boolean;
  /** Absent from app versions before it; false on a Mac that cannot run Computer Use. */
  computerUseAvailable?: boolean;
};

export interface DesktopMacPermissionsBridge {
  getAll(): Promise<MacPermissions>;
  request(id: MacPermissionId): Promise<void>;
  openSystemSettings(id: MacPermissionId): Promise<void>;
  onChange(callback: (status: MacPermissions) => void): () => void;
}

export function desktopMacPermissions(): DesktopMacPermissionsBridge | undefined {
  if (typeof window === "undefined") return;
  return (window.rome as { macPermissions?: DesktopMacPermissionsBridge } | undefined)
    ?.macPermissions;
}
