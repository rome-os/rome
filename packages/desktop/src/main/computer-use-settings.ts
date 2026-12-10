import {
  createHelperPermissionCache,
  helperAvailable,
  type HelperPermissionCache,
  launchPermissionSetup,
  probeHelperPermissions,
} from "@rome-os/node-core/host";
import { shell } from "electron";
import type { SettingsAccess } from "./app-shims/store";
import { createLogger } from "./logger";

const log = createLogger("computer-use-settings");
const GRANT_CONFIRMED_KEY = "computerUse.grantConfirmed";
/**
 * Set once the person asks for Computer Use here. Until then nothing checks the grants, because
 * a check on macOS 26 lists the app in System Settings.
 */
export const COMPUTER_USE_REQUESTED_KEY = "computerUse.requested";

const panes = {
  accessibility: {
    setup: "accessibility",
    url: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  },
  screenRecording: {
    setup: "screen-recording",
    url: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  },
} as const;
export type ComputerUsePane = keyof typeof panes;

/**
 * Computer Use on this Mac: the app's own Accessibility and Screen Recording, which its helper
 * child uses. `helperPath` is the helper program inside the app.
 */
export function createComputerUseSettings(
  helperPath: string,
  enabled: () => boolean,
  options: {
    probePermissions?: typeof probeHelperPermissions;
    getLocale?: () => string | undefined;
    permissionCache?: HelperPermissionCache;
    permissionCacheTtlMs?: number;
    forceCooldownMs?: number;
    now?: () => number;
    settings?: SettingsAccess;
    available?: (path: string) => boolean;
  } = {},
) {
  const {
    probePermissions = probeHelperPermissions,
    permissionCacheTtlMs = 15_000,
    forceCooldownMs = 2_000,
    now = Date.now,
    permissionCache = createHelperPermissionCache({ probe: probePermissions, now }),
    available = helperAvailable,
  } = options;
  const listeners = new Set<() => void>();
  const presentPath = () => (available(helperPath) ? helperPath : undefined);
  const isOptedIn = () => options.settings?.read(COMPUTER_USE_REQUESTED_KEY) === "true";
  const status = () => {
    const active = enabled();
    const optedIn = isOptedIn();
    const path = presentPath();
    const helperPresent = Boolean(path);
    const permissionResult =
      active && optedIn && path ? permissionCache.peek(path)?.result : undefined;
    const permissionsGranted = permissionResult === true;
    const state = !active
      ? "off"
      : !helperPresent
        ? "unavailable"
        : !optedIn
          ? "not_set_up"
          : permissionsGranted
            ? "on"
            : "needs_permission";
    return {
      enabled: active,
      helperPresent,
      optedIn,
      permissionResult,
      permissionsGranted,
      state,
    } as const;
  };
  let grantConfirmed = options.settings?.read(GRANT_CONFIRMED_KEY) === "true";
  function rememberGrant() {
    if (grantConfirmed) return;
    grantConfirmed = true;
    try {
      options.settings?.write(GRANT_CONFIRMED_KEY, "true");
    } catch (error) {
      log.warn(`Could not save Computer Use grant history (${String(error)})`);
    }
  }
  if (status().permissionsGranted) rememberGrant();
  let published: ReturnType<typeof status> | undefined;
  function publishIfChanged() {
    const current = status();
    if (current.permissionsGranted) rememberGrant();
    if (
      published?.state === current.state &&
      published.helperPresent === current.helperPresent &&
      published.optedIn === current.optedIn &&
      published.permissionResult === current.permissionResult
    )
      return;
    published = current;
    for (const listener of listeners) listener();
  }
  let invalidatingLocally = false;
  permissionCache.onChange(() => {
    publishIfChanged();
    if (invalidatingLocally || !isOptedIn()) return;
    const path = enabled() ? presentPath() : undefined;
    if (path && !permissionCache.peek(path, permissionCacheTtlMs)) {
      void refreshPermissions();
    }
  });
  function onChange(listener: () => void) {
    published ??= status();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }
  function invalidatePermissions() {
    invalidatingLocally = true;
    try {
      permissionCache.invalidate();
    } finally {
      invalidatingLocally = false;
    }
    publishIfChanged();
  }
  async function refreshPermissions({ force = false } = {}): Promise<void> {
    if (!isOptedIn()) {
      publishIfChanged();
      return;
    }
    const path = enabled() ? presentPath() : undefined;
    if (!path) {
      invalidatePermissions();
      return;
    }
    publishIfChanged();
    await permissionCache.check(path, {
      ttlMs: permissionCacheTtlMs,
      force,
      forceCooldownMs,
    });
  }
  function refreshForLifecycle({ activate = false } = {}): void {
    if (!enabled() || !isOptedIn()) return;
    void refreshPermissions({ force: activate && status().state === "needs_permission" });
  }
  function setOptedIn(optedIn: boolean) {
    try {
      options.settings?.write(COMPUTER_USE_REQUESTED_KEY, optedIn ? "true" : "false");
    } catch (error) {
      log.warn(`Could not save the Computer Use choice (${String(error)})`);
    }
    if (!optedIn) invalidatePermissions();
    else publishIfChanged();
  }
  function refreshAfterSetup() {
    invalidatePermissions();
    void refreshPermissions({ force: true });
  }
  /** Opens the guide beside System Settings, or System Settings itself when the guide cannot open. */
  const openGuided = async (pane?: ComputerUsePane) => {
    setOptedIn(true);
    invalidatePermissions();
    const path = presentPath();
    if (path) {
      try {
        const locale = options.getLocale?.();
        await launchPermissionSetup({
          helperPath: path,
          ...(pane ? { pane: panes[pane].setup } : {}),
          ...(locale ? { locale } : {}),
        });
        refreshAfterSetup();
        return;
      } catch (error) {
        log.warn(`Could not open the Computer Use permission guide (${String(error)})`);
      }
    }
    await shell.openExternal(panes[pane ?? "accessibility"].url);
    refreshAfterSetup();
  };
  const setup = () => openGuided();
  const open = (pane: ComputerUsePane) => openGuided(pane);

  return {
    get optedIn() {
      return isOptedIn();
    },
    setOptedIn,
    status,
    grantConfirmed: () => grantConfirmed,
    setup,
    open,
    refreshPermissions,
    refreshForLifecycle,
    invalidatePermissions,
    onChange,
  };
}
