import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  createHelperPermissionCache,
  type ComputerUseOptInSource,
  type EnsureComputerUseHelper,
  type HelperPermissionCache,
  isComputerUseOptedIn,
  launchPermissionSetup,
  probeHelperPermissions,
  setComputerUseOptIn,
} from "@rome-os/node-core/host";
import { shell } from "electron";
import type { SettingsAccess } from "./app-shims/store";
import { createLogger } from "./logger";

const log = createLogger("computer-use-settings");
const GRANT_CONFIRMED_KEY = "computerUse.grantConfirmed";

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

export function createComputerUseSettings(
  helperPath: string | (() => string),
  enabled: () => boolean,
  options: {
    ensureHelper?: EnsureComputerUseHelper;
    helperReady?: () => boolean;
    helperAvailable?: () => boolean;
    probePermissions?: typeof probeHelperPermissions;
    getLocale?: () => string | undefined;
    permissionCache?: HelperPermissionCache;
    permissionCacheTtlMs?: number;
    forceCooldownMs?: number;
    now?: () => number;
    settings?: SettingsAccess;
    isOptedIn?: () => boolean;
    setOptedIn?: (optedIn: boolean, source?: ComputerUseOptInSource) => void;
  } = {},
) {
  const {
    probePermissions = probeHelperPermissions,
    permissionCacheTtlMs = 15_000,
    forceCooldownMs = 2_000,
    now = Date.now,
    isOptedIn = isComputerUseOptedIn,
    permissionCache = createHelperPermissionCache({ probe: probePermissions, now }),
  } = options;
  const listeners = new Set<() => void>();
  let ready = true;
  function presentPath() {
    if (!(options.helperReady?.() ?? ready)) return;
    try {
      const path = typeof helperPath === "string" ? helperPath : helperPath();
      if (existsSync(join(path, "Contents/MacOS/RomeComputerUse"))) return path;
    } catch {
      // Discovery can fail when an explicit development override is missing.
    }
  }
  const status = () => {
    const active = enabled();
    const optedIn = isOptedIn();
    const path = presentPath();
    const helperPresent = Boolean(path || options.helperAvailable?.());
    const permissionResult =
      active && optedIn && path ? permissionCache.peek(path)?.result : undefined;
    const permissionsGranted = permissionResult === true;
    const state = !active
      ? "off"
      : !helperPresent
        ? "helper_missing"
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
    // A finite TTL also treats an entry kept stale through a scoped session's permission loss as missing.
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
    void Promise.resolve().then(async () => {
      if (!enabled() || !isOptedIn()) return;
      if (!presentPath() && options.helperAvailable?.() && options.ensureHelper) {
        await ensureReady();
      }
      await refreshPermissions({ force: activate && status().state === "needs_permission" });
    });
  }
  function recordOptIn(optedIn: boolean, source?: ComputerUseOptInSource) {
    if (options.setOptedIn) options.setOptedIn(optedIn, source);
    else setComputerUseOptIn(optedIn, { source });
  }
  function setOptedIn(optedIn: boolean, source: ComputerUseOptInSource = "manual") {
    recordOptIn(optedIn, source);
    if (!optedIn) invalidatePermissions();
    else publishIfChanged();
  }
  function refreshAfterSetup() {
    invalidatePermissions();
    void refreshPermissions({ force: true });
  }
  async function ensureReady(force = false) {
    try {
      ready = force ? await options.ensureHelper!({ force: true }) : await options.ensureHelper!();
    } catch {
      ready = false;
    }
    return ready;
  }
  const openGuided = async (pane?: ComputerUsePane) => {
    try {
      setOptedIn(true, "tray");
    } catch {
      // Allow opening the permission guide even if the preference file cannot be written.
    }
    invalidatePermissions();
    for (const force of [false, true]) {
      if (force && !options.ensureHelper) break;
      if (options.ensureHelper && !(await ensureReady(force))) break;
      const path = presentPath();
      if (!path) break;
      try {
        const locale = options.getLocale?.();
        await launchPermissionSetup({
          appPath: path,
          ...(pane ? { pane: panes[pane].setup } : {}),
          ...(locale ? { locale } : {}),
        });
      } catch {
        // A signature failure can leave every file that the readiness check looks for.
        continue;
      }
      refreshAfterSetup();
      return;
    }
    await shell.openExternal(panes[pane ?? "accessibility"].url);
    refreshAfterSetup();
  };
  const setup = () => openGuided();
  const open = (pane: ComputerUsePane) => openGuided(pane);
  const revealHelper = async () => {
    const path = (!options.ensureHelper || (await ensureReady())) && presentPath();
    if (path) shell.showItemInFolder(path);
  };

  return {
    get optedIn() {
      return isOptedIn();
    },
    setOptedIn,
    status,
    grantConfirmed: () => grantConfirmed,
    setup,
    open,
    revealHelper,
    refreshPermissions,
    refreshForLifecycle,
    invalidatePermissions,
    onChange,
  };
}
