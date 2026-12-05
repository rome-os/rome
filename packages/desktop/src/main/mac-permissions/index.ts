import { BrowserWindow, Notification, shell, systemPreferences, type WebContents } from "electron";
import { z } from "zod";
import type { SettingsAccess } from "../app-shims/store";
import type { createComputerUseSettings } from "../computer-use-settings";
import { handleFromMacPermissionPage } from "../ipc-trust";
import { createLogger } from "../logger";
import { NOTIFICATIONS_ENABLED_KEY, notificationsEnabled } from "../notifications";

const log = createLogger("mac-permissions");
const permissionId = z.enum(["notifications", "microphone", "shareSelection", "computerUse"]);

export type MacPermissionId = z.infer<typeof permissionId>;
export type MacPermissionState = "on" | "off" | "denied" | "waiting" | "unknown";
export type MacPermissions = Record<MacPermissionId, MacPermissionState> & {
  notificationsPreference: boolean;
};

const systemSettings = {
  notifications: "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
  microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  shareSelection: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
};
const poll = {
  shareSelection: { interval: 1_500, duration: 180_000 },
  computerUse: { interval: 2_000, duration: 300_000 },
};
type PolledPermission = keyof typeof poll;
type ComputerUseSettings = Pick<
  ReturnType<typeof createComputerUseSettings>,
  "status" | "cachedPermissions" | "forceRefreshDelay" | "setup" | "refreshPermissions" | "onChange"
>;

export function watchMacPermissions(
  settings: SettingsAccess,
  computerUse: ComputerUseSettings,
  changed: (permissions: MacPermissions) => void,
  shareSelection = { requested: false },
) {
  const waiting = new Map<PolledPermission, { timer: NodeJS.Timeout; deadline: number }>();
  const requests = new Set<MacPermissionId>();
  let active = true;
  let trailingComputerUseCheck: NodeJS.Timeout | undefined;

  function getAll(): MacPermissions {
    const microphone = systemPreferences.getMediaAccessStatus("microphone");
    // On macOS 26, a passive Accessibility check can launch universalAccessAuthWarn and write to TCC.
    const trusted =
      shareSelection.requested && systemPreferences.isTrustedAccessibilityClient(false);
    const computer = computerUse.status();
    const cached =
      computer.optedIn && computer.enabled ? computerUse.cachedPermissions() : undefined;
    return {
      // Electron exposes presenter support but not the OS authorization result.
      notifications: "unknown",
      notificationsPreference: notificationsEnabled(settings),
      microphone: requests.has("microphone")
        ? "waiting"
        : microphone === "granted"
          ? "on"
          : microphone === "denied" || microphone === "restricted"
            ? "denied"
            : microphone === "not-determined"
              ? "off"
              : "unknown",
      shareSelection: trusted
        ? "on"
        : waiting.has("shareSelection")
          ? "waiting"
          : shareSelection.requested
            ? "denied"
            : "off",
      computerUse: computer.permissionsGranted
        ? "on"
        : waiting.has("computerUse")
          ? "waiting"
          : !computer.optedIn || !computer.enabled
            ? "off"
            : cached === false
              ? "denied"
              : "unknown",
    };
  }

  function stop(id: PolledPermission) {
    const watch = waiting.get(id);
    if (watch) clearTimeout(watch.timer);
    waiting.delete(id);
  }

  function publish() {
    if (!active) return;
    const status = getAll();
    for (const id of waiting.keys()) {
      if (status[id] === "on") stop(id);
    }
    changed(status);
  }

  function refreshComputerUse(force: boolean) {
    const computer = computerUse.status();
    if (!computer.optedIn || !computer.enabled) return Promise.resolve();
    return computerUse.refreshPermissions({ force }).catch((error) => {
      log.warn(`Could not check Computer Use permissions (${String(error)})`);
    });
  }

  function stopTrailingComputerUseCheck() {
    clearTimeout(trailingComputerUseCheck);
    trailingComputerUseCheck = undefined;
  }

  function recheckComputerUse() {
    if (!active) return;
    const computer = computerUse.status();
    if (!computer.optedIn || !computer.enabled) return;
    const delay = computerUse.forceRefreshDelay();
    if (delay > 0) {
      trailingComputerUseCheck ??= setTimeout(() => {
        trailingComputerUseCheck = undefined;
        recheckComputerUse();
      }, delay);
      return;
    }
    stopTrailingComputerUseCheck();
    void refreshComputerUse(true).then(publish);
  }

  function start(id: PolledPermission) {
    if (!active) return;
    stop(id);
    const { interval, duration } = poll[id];
    const deadline = Date.now() + duration;
    const tick = async () => {
      const watch = waiting.get(id);
      if (!watch || watch.deadline !== deadline) return;
      if (Date.now() >= deadline) {
        stop(id);
        publish();
        return;
      }
      if (id === "computerUse") await refreshComputerUse(true);
      // A focus event, navigation or close may stop this watch during a probe.
      if (waiting.get(id) !== watch) return;
      publish();
      if (waiting.get(id) === watch) {
        watch.timer = setTimeout(tick, Math.min(interval, Math.max(0, deadline - Date.now())));
      }
    };
    waiting.set(id, { timer: setTimeout(tick, interval), deadline });
  }

  const off = computerUse.onChange(publish);
  const initial = computerUse.status();
  if (initial.optedIn && initial.enabled && computerUse.cachedPermissions() === undefined) {
    void refreshComputerUse(false).then(publish);
  }

  async function act(id: MacPermissionId, openSettings = false) {
    if (!active || requests.has(id)) return;
    requests.add(id);
    try {
      if (id === "computerUse") {
        start(id);
        publish();
        await computerUse.setup();
      } else if (id === "shareSelection") {
        if (openSettings) {
          if (shareSelection.requested) start(id);
          await shell.openExternal(systemSettings[id]);
        } else {
          shareSelection.requested = true;
          if (!systemPreferences.isTrustedAccessibilityClient(true)) start(id);
        }
      } else if (id === "notifications" && !openSettings) {
        const enabled = !notificationsEnabled(settings);
        settings.write(NOTIFICATIONS_ENABLED_KEY, String(enabled));
        // Creating Electron's presenter requests authorization without showing a notification.
        if (enabled) Notification.isSupported();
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

  const stopPolling = () => {
    stopTrailingComputerUseCheck();
    for (const id of waiting.keys()) stop(id);
  };
  return {
    getAll,
    request: (id: MacPermissionId) => act(id),
    openSystemSettings: (id: MacPermissionId) => act(id, true),
    onFocus: () => {
      publish();
      recheckComputerUse();
    },
    stopPolling,
    dispose: () => {
      active = false;
      stopPolling();
      off();
    },
  };
}

export function registerMacPermissionHandlers(
  settings: SettingsAccess,
  computerUse: ComputerUseSettings,
) {
  const shareSelection = { requested: false };
  const watches = new Map<
    WebContents,
    {
      watch: ReturnType<typeof watchMacPermissions>;
      stop: () => void;
    }
  >();
  const getWatch = (sender: WebContents) => {
    const win = BrowserWindow.fromWebContents(sender);
    if (!win) throw new Error("This page has no permission window.");
    const existing = watches.get(sender);
    if (existing) return existing.watch;
    const watch = watchMacPermissions(
      settings,
      computerUse,
      (status) => sender.send("macPermissions:changed", status),
      shareSelection,
    );
    const stop = () => {
      watch.dispose();
      watches.delete(sender);
      win.removeListener("focus", watch.onFocus);
      win.removeListener("show", watch.onFocus);
      win.removeListener("hide", watch.stopPolling);
      sender.removeListener("did-start-navigation", navigate);
      sender.removeListener("destroyed", stop);
    };
    const navigate = ({
      isMainFrame,
      isSameDocument,
    }: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
      if (isMainFrame && !isSameDocument) stop();
    };
    watches.set(sender, { watch, stop });
    win.on("focus", watch.onFocus);
    win.on("show", watch.onFocus);
    win.on("hide", watch.stopPolling);
    sender.on("did-start-navigation", navigate);
    sender.once("destroyed", stop);
    return watch;
  };
  const idArgs = z.tuple([permissionId]);

  handleFromMacPermissionPage("macPermissions:getAll", ({ sender }, ...args) => {
    z.tuple([]).parse(args);
    return getWatch(sender).getAll();
  });
  handleFromMacPermissionPage("macPermissions:request", ({ sender }, ...args) => {
    const [id] = idArgs.parse(args);
    return getWatch(sender).request(id);
  });
  handleFromMacPermissionPage("macPermissions:openSystemSettings", ({ sender }, ...args) => {
    const [id] = idArgs.parse(args);
    return getWatch(sender).openSystemSettings(id);
  });

  return (sender: WebContents) => watches.get(sender)?.stop();
}
