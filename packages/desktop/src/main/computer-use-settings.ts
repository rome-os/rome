import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type EnsureComputerUseHelper,
  launchPermissionSetup,
  probeHelperPermissions,
} from "@rome-os/node-core/host";
import { shell } from "electron";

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
    permissionCacheTtlMs?: number;
    now?: () => number;
  } = {},
) {
  const {
    probePermissions = probeHelperPermissions,
    permissionCacheTtlMs = 15_000,
    now = Date.now,
  } = options;
  const listeners = new Set<() => void>();
  const cache = new Map<string, { granted: boolean; checkedAt: number }>();
  const inFlight = new Map<string, Promise<void>>();
  let generation = 0;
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
    const path = presentPath();
    const helperPresent = Boolean(path || options.helperAvailable?.());
    const cached = path ? cache.get(path) : undefined;
    const fresh = Boolean(cached && now() - cached.checkedAt < permissionCacheTtlMs);
    const permissionsGranted = Boolean(active && path && fresh && cached?.granted);
    const state = !active
      ? "off"
      : !helperPresent
        ? "helper_missing"
        : permissionsGranted
          ? "on"
          : "needs_permission";
    return { enabled: active, helperPresent, permissionsGranted, state } as const;
  };
  let published: ReturnType<typeof status> | undefined;
  function publish() {
    const current = status();
    if (published?.state === current.state && published.helperPresent === current.helperPresent)
      return;
    published = current;
    for (const listener of listeners) listener();
  }
  function onChange(listener: () => void) {
    published ??= status();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }
  function invalidatePermissions() {
    generation++;
    cache.clear();
    inFlight.clear();
    publish();
  }
  async function refreshPermissions({ force = false } = {}): Promise<void> {
    publish();
    const path = enabled() ? presentPath() : undefined;
    if (!path) {
      if (cache.size || inFlight.size) invalidatePermissions();
      return;
    }
    const existing = inFlight.get(path);
    if (existing) return existing;
    const cached = cache.get(path);
    if (!force && cached && now() - cached.checkedAt < permissionCacheTtlMs) return;
    const currentGeneration = generation;
    const checking = Promise.resolve()
      .then(() => (currentGeneration === generation ? probePermissions(path) : undefined))
      .catch(() => undefined)
      .then((result) => {
        if (currentGeneration !== generation) return;
        inFlight.delete(path);
        cache.set(path, { granted: result === true, checkedAt: now() });
        publish();
      });
    inFlight.set(path, checking);
    return checking;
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

  return { status, setup, open, revealHelper, refreshPermissions, invalidatePermissions, onChange };
}
