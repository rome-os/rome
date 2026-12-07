import { BrowserWindow, ipcMain, shell, systemPreferences, type WebContents } from "electron";
import { z } from "zod";
import type { SettingsAccess } from "../app-shims/store";
import type { createComputerUseSettings } from "../computer-use-settings";
import {
  handleFromMacPermissionPage,
  isMacPermissionDashboard,
  isOnboardingSender,
} from "../ipc-trust";
import { createLogger } from "../logger";
import {
  NOTIFICATIONS_ENABLED_KEY,
  notificationsEnabled,
  notificationsRequested,
  requestNotificationAuthorization,
} from "../notifications";
import { SHARE_SELECTION_REQUESTED_KEY } from "../share-shortcut/state";

const log = createLogger("mac-permissions");
const permissionId = z.enum(["notifications", "microphone", "shareSelection", "computerUse"]);

export type MacPermissionId = z.infer<typeof permissionId>;
export type MacPermissionState = "on" | "off" | "denied" | "waiting" | "unknown";
export type MacPermissions = Record<MacPermissionId, MacPermissionState> & {
  notificationsPreference: boolean;
  notificationsRequested: boolean;
  computerUseDeviceEnabled: boolean;
  /** The helper's Computer Use switch, or null while the helper does not answer. */
  computerUseSwitch: boolean | null;
  /** Whether the helper admits programs other than the Rome app, or null while it does not answer. */
  computerUseAllowAnyCaller: boolean | null;
};

const systemSettings = {
  notifications: "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  shareSelection: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
};
const FIRST_POLL_DELAY_MS = 3_000;
const MAX_POLL_DELAY_MS = 15_000;
const pollDurationMs = { shareSelection: 180_000, computerUse: 300_000 };
type PolledPermission = keyof typeof pollDurationMs;
type ComputerUseSettings = Pick<
  ReturnType<typeof createComputerUseSettings>,
  | "status"
  | "grantConfirmed"
  | "setup"
  | "setSwitch"
  | "setAllowAnyCaller"
  | "refreshPermissions"
  | "onChange"
>;

export function watchMacPermissions(
  settings: SettingsAccess,
  computerUse: ComputerUseSettings,
  changed: (permissions: MacPermissions) => void,
) {
  const waiting = new Map<PolledPermission, { timer: NodeJS.Timeout; expiry: NodeJS.Timeout }>();
  const requests = new Set<MacPermissionId>();
  let active = true;

  function computerUseState(): MacPermissionState {
    const { enabled, switchOn, permissionResult } = computerUse.status();
    if (!enabled || (!switchOn && !requests.has("computerUse"))) return "off";
    if (permissionResult === true) return "on";
    if (waiting.has("computerUse")) return "waiting";
    if (permissionResult === undefined) return "unknown";
    return computerUse.grantConfirmed() ? "denied" : "off";
  }

  function getAll(): MacPermissions {
    const microphone = systemPreferences.getMediaAccessStatus("microphone");
    // A silent check on macOS 26 can create the first TCC entry, so wait for an explicit request or shortcut press.
    const shareSelectionRequested = settings.read(SHARE_SELECTION_REQUESTED_KEY) === "true";
    const shareSelectionTrusted =
      shareSelectionRequested && systemPreferences.isTrustedAccessibilityClient(false);
    return {
      // Electron exposes presenter support but not the OS authorization result.
      notifications: "unknown",
      notificationsPreference: notificationsEnabled(settings),
      notificationsRequested: notificationsRequested(settings),
      microphone: requests.has("microphone")
        ? "waiting"
        : microphone === "granted"
          ? "on"
          : microphone === "denied" || microphone === "restricted"
            ? "denied"
            : microphone === "not-determined"
              ? "off"
              : "unknown",
      shareSelection: shareSelectionTrusted
        ? "on"
        : waiting.has("shareSelection")
          ? "waiting"
          : shareSelectionRequested
            ? "denied"
            : "off",
      computerUse: computerUseState(),
      computerUseDeviceEnabled: computerUse.status().enabled,
      computerUseSwitch: computerUse.status().switchOn ?? null,
      computerUseAllowAnyCaller: computerUse.status().allowAnyCaller ?? null,
    };
  }

  function stop(id: PolledPermission) {
    const watch = waiting.get(id);
    if (watch) {
      clearTimeout(watch.timer);
      clearTimeout(watch.expiry);
    }
    waiting.delete(id);
  }

  function publish() {
    if (!active) return;
    const status = getAll();
    for (const id of waiting.keys()) {
      if (status[id] === "on" || status[id] === "off") stop(id);
    }
    changed(status);
  }

  function start(id: PolledPermission) {
    stop(id);
    let delay = FIRST_POLL_DELAY_MS;
    const tick = async () => {
      if (id === "computerUse") {
        await computerUse.refreshPermissions().catch((error) => {
          log.warn(`Could not check Computer Use permissions (${String(error)})`);
        });
      }
      // Grant or expiry can stop this poll while the helper answers.
      if (waiting.get(id) !== watch) return;
      publish();
      if (waiting.get(id) === watch) {
        delay = Math.min(delay * 2, MAX_POLL_DELAY_MS);
        watch.timer = setTimeout(tick, delay);
      }
    };
    const watch = {
      timer: setTimeout(tick, delay),
      expiry: setTimeout(() => {
        stop(id);
        publish();
      }, pollDurationMs[id]),
    };
    waiting.set(id, watch);
  }

  const off = computerUse.onChange(publish);

  async function act(id: MacPermissionId, openSettings = false, dashboard = false) {
    if (!active || requests.has(id)) return;
    requests.add(id);
    try {
      if (id === "computerUse") {
        if (!computerUse.status().enabled) return;
        start(id);
        publish();
        await computerUse.setup();
      } else if (id === "shareSelection") {
        if (openSettings) {
          if (settings.read(SHARE_SELECTION_REQUESTED_KEY) === "true") start(id);
          await shell.openExternal(systemSettings[id]);
        } else {
          const trusted = systemPreferences.isTrustedAccessibilityClient(true);
          settings.write(SHARE_SELECTION_REQUESTED_KEY, "true");
          if (!trusted) start(id);
        }
      } else if (id === "notifications" && !openSettings) {
        settings.write(NOTIFICATIONS_ENABLED_KEY, "true");
        if (dashboard && notificationsRequested(settings))
          await shell.openExternal(systemSettings[id]);
        else requestNotificationAuthorization(settings);
      } else if (
        openSettings ||
        systemPreferences.getMediaAccessStatus("microphone") !== "not-determined"
      ) {
        await shell.openExternal(systemSettings[id]);
      } else {
        publish();
        await systemPreferences.askForMediaAccess("microphone");
      }
    } catch (error) {
      if (id === "computerUse" || id === "shareSelection") stop(id);
      throw error;
    } finally {
      requests.delete(id);
      publish();
    }
  }

  /** Changes one of the helper's Computer Use settings, then publishes what the helper says. */
  async function setComputerUse(setting: "switch" | "allowAnyCaller", on: boolean) {
    if (!active || !computerUse.status().enabled) return;
    try {
      if (setting === "switch") await computerUse.setSwitch(on);
      else await computerUse.setAllowAnyCaller(on);
    } finally {
      publish();
    }
  }

  return {
    getAll,
    setComputerUse,
    request: (id: MacPermissionId, dashboard?: boolean) => act(id, false, dashboard),
    openSystemSettings: (id: MacPermissionId) => act(id, true),
    onFocus: publish,
    dispose: () => {
      active = false;
      for (const id of waiting.keys()) stop(id);
      off();
    },
  };
}

export function registerMacPermissionHandlers(
  settings: SettingsAccess,
  computerUse: ComputerUseSettings,
  instanceOrigin: () => string | null,
) {
  const pages = new Map<WebContents, () => void>();
  // The user can leave a page while System Settings is open. The grant outlives its subscribers.
  const listeners = new Set<(status: MacPermissions) => void>();
  const watch = watchMacPermissions(settings, computerUse, (status) => {
    for (const listener of listeners) listener(status);
  });

  ipcMain.on("macPermissions:isDashboard", (event) => {
    event.returnValue = isMacPermissionDashboard(event, instanceOrigin());
  });

  function subscribe({ sender, senderFrame }: Electron.IpcMainInvokeEvent) {
    if (pages.has(sender)) return;
    const win = BrowserWindow.fromWebContents(sender);
    if (!win) throw new Error("This page has no permission window.");
    const publish = (status: MacPermissions) => {
      const event = { sender, senderFrame };
      if (isOnboardingSender(event) || isMacPermissionDashboard(event, instanceOrigin())) {
        sender.send("macPermissions:changed", status);
      }
    };
    const stop = () => {
      pages.delete(sender);
      listeners.delete(publish);
      win.removeListener("focus", watch.onFocus);
      win.removeListener("show", watch.onFocus);
      sender.removeListener("did-start-navigation", navigate);
      sender.removeListener("destroyed", stop);
    };
    const navigate = ({
      isMainFrame,
      isSameDocument,
    }: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
      if (isMainFrame && !isSameDocument) stop();
    };
    pages.set(sender, stop);
    listeners.add(publish);
    win.on("focus", watch.onFocus);
    win.on("show", watch.onFocus);
    sender.on("did-start-navigation", navigate);
    sender.once("destroyed", stop);
  }

  const idArgs = z.tuple([permissionId]);
  handleFromMacPermissionPage(
    "macPermissions:getAll",
    (event, ...args) => {
      z.tuple([]).parse(args);
      subscribe(event);
      return watch.getAll();
    },
    instanceOrigin,
  );
  handleFromMacPermissionPage(
    "macPermissions:request",
    (event, ...args) => {
      const [id] = idArgs.parse(args);
      subscribe(event);
      return watch.request(id, !isOnboardingSender(event));
    },
    instanceOrigin,
  );
  handleFromMacPermissionPage(
    "macPermissions:openSystemSettings",
    (event, ...args) => {
      const [id] = idArgs.parse(args);
      subscribe(event);
      return watch.openSystemSettings(id);
    },
    instanceOrigin,
  );

  const onArgs = z.tuple([z.boolean()]);
  handleFromMacPermissionPage(
    "macPermissions:setComputerUse",
    (event, ...args) => {
      const [on] = onArgs.parse(args);
      subscribe(event);
      return watch.setComputerUse("switch", on);
    },
    instanceOrigin,
  );
  handleFromMacPermissionPage(
    "macPermissions:setAllowAnyCaller",
    (event, ...args) => {
      const [on] = onArgs.parse(args);
      subscribe(event);
      return watch.setComputerUse("allowAnyCaller", on);
    },
    instanceOrigin,
  );

  return (sender: WebContents) => pages.get(sender)?.();
}
