import { existsSync } from "node:fs";
import {
  isComputerUseOptedIn,
  launchPermissionSetup,
  probeHelperPermissions,
  setComputerUseOptIn,
} from "@rome-os/node-core/host";
import { shell } from "electron";
import { beforeEach, expect, it, rs } from "@rstest/core";
import { createComputerUseSettings } from "./computer-use-settings";

rs.mock("node:fs", () => ({ existsSync: rs.fn() }));
import * as hostApi from "@rome-os/node-core/host" with { rstest: "importActual" };

rs.mock("@rome-os/node-core/host", () => ({
  ...hostApi,
  isComputerUseOptedIn: rs.fn(),
  setComputerUseOptIn: rs.fn(),
  launchPermissionSetup: rs.fn(),
  probeHelperPermissions: rs.fn(),
}));
rs.mock("electron", () => ({
  shell: { openExternal: rs.fn(), showItemInFolder: rs.fn() },
}));

const helperPath = "/Users/test/.rome-computer-use/Rome Computer Use.app";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

beforeEach(() => {
  rs.resetAllMocks();
  rs.mocked(isComputerUseOptedIn).mockReturnValue(true);
});

it("reads the preference and bundle status passively and reveals an installed helper", () => {
  let enabled = false;
  const { status, revealHelper } = createComputerUseSettings(helperPath, () => enabled);

  rs.mocked(existsSync).mockReturnValue(false);
  expect(status()).toEqual({
    enabled: false,
    helperPresent: false,
    optedIn: true,
    permissionResult: undefined,
    permissionsGranted: false,
    state: "off",
  });
  revealHelper();
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
  enabled = true;
  rs.mocked(existsSync).mockReturnValue(true);
  expect(status()).toEqual({
    enabled: true,
    helperPresent: true,
    optedIn: true,
    permissionResult: undefined,
    permissionsGranted: false,
    state: "needs_permission",
  });
  expect(existsSync).toHaveBeenCalledWith(`${helperPath}/Contents/MacOS/RomeComputerUse`);
  expect(shell.openExternal).not.toHaveBeenCalled();
  expect(launchPermissionSetup).not.toHaveBeenCalled();
  revealHelper();
  expect(shell.showItemInFolder).toHaveBeenCalledWith(helperPath);
});

it("opens the same native guide for full and focused setup", async () => {
  rs.mocked(existsSync).mockReturnValue(true);
  const { setup, open } = createComputerUseSettings(helperPath, () => false);
  await setup();
  await open("accessibility");
  await open("screenRecording");
  expect(setComputerUseOptIn).toHaveBeenCalledTimes(3);
  expect(setComputerUseOptIn).toHaveBeenLastCalledWith(true, { source: "tray" });
  expect(launchPermissionSetup).toHaveBeenNthCalledWith(1, { appPath: helperPath });
  expect(launchPermissionSetup).toHaveBeenNthCalledWith(2, {
    appPath: helperPath,
    pane: "accessibility",
  });
  expect(launchPermissionSetup).toHaveBeenNthCalledWith(3, {
    appPath: helperPath,
    pane: "screen-recording",
  });
  expect(shell.openExternal).not.toHaveBeenCalled();
});

it("opens the macOS privacy pane when the helper is missing or fails to launch", async () => {
  const { setup, open } = createComputerUseSettings(helperPath, () => false);
  rs.mocked(existsSync).mockReturnValue(false);
  await setup();
  await open("accessibility");
  expect(launchPermissionSetup).not.toHaveBeenCalled();
  rs.mocked(existsSync).mockReturnValue(true);
  rs.mocked(launchPermissionSetup).mockRejectedValueOnce(new Error("signature failed"));
  await setup();
  rs.mocked(launchPermissionSetup).mockRejectedValueOnce(new Error("LaunchServices failed"));
  await open("screenRecording");
  expect(launchPermissionSetup).toHaveBeenCalledTimes(2);
  expect(shell.openExternal).toHaveBeenNthCalledWith(
    1,
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  );
  expect(shell.openExternal).toHaveBeenNthCalledWith(
    2,
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  );
  expect(shell.openExternal).toHaveBeenNthCalledWith(
    3,
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  );
  expect(shell.openExternal).toHaveBeenNthCalledWith(
    4,
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  );
});

it.each([
  "setup",
  "open",
  "revealHelper",
] as const)("repairs a deleted staged helper on %s", async (action) => {
  rs.mocked(existsSync).mockReturnValue(false);
  const ensureHelper = rs.fn(async () => {
    rs.mocked(existsSync).mockReturnValue(true);
    return true;
  });
  const settings = createComputerUseSettings(helperPath, () => true, { ensureHelper });
  expect(settings.status().helperPresent).toBe(false);
  expect(ensureHelper).not.toHaveBeenCalled();
  if (action === "open") await settings.open("screenRecording");
  else await settings[action]();
  expect(ensureHelper).toHaveBeenCalledTimes(1);
  if (action === "revealHelper") expect(shell.showItemInFolder).toHaveBeenCalledWith(helperPath);
  else
    expect(launchPermissionSetup).toHaveBeenCalledWith(
      action === "setup"
        ? { appPath: helperPath }
        : { appPath: helperPath, pane: "screen-recording" },
    );
  expect(shell.openExternal).not.toHaveBeenCalled();
});

it("keeps a rejected staged bundle unavailable when repair fails", async () => {
  rs.mocked(existsSync).mockReturnValue(true);
  const settings = createComputerUseSettings(helperPath, () => true, {
    helperReady: () => false,
    ensureHelper: async () => {
      throw new Error("unsafe directory");
    },
  });
  expect(settings.status().helperPresent).toBe(false);
  await settings.revealHelper();
  await settings.open("screenRecording");
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
  expect(launchPermissionSetup).not.toHaveBeenCalled();
  expect(shell.openExternal).toHaveBeenCalledWith(expect.stringContaining("Privacy_ScreenCapture"));
});

it("probes the staged bundle only while enabled and ready", async () => {
  let enabled = false;
  let ready = false;
  const settings = createComputerUseSettings(helperPath, () => enabled, {
    helperReady: () => ready,
    helperAvailable: () => true,
  });
  rs.mocked(existsSync).mockReturnValue(true);
  await settings.refreshPermissions();
  enabled = true;
  await settings.refreshPermissions();
  expect(probeHelperPermissions).not.toHaveBeenCalled();
  expect(settings.status().state).toBe("needs_permission");

  ready = true;
  rs.mocked(probeHelperPermissions).mockResolvedValue(true);
  await settings.refreshPermissions();
  expect(probeHelperPermissions).toHaveBeenCalledExactlyOnceWith(helperPath);
  expect(settings.status()).toMatchObject({ permissionsGranted: true, state: "on" });

  enabled = false;
  await settings.refreshPermissions();
  expect(settings.status().state).toBe("off");
  enabled = true;
  await settings.refreshPermissions();
  expect(probeHelperPermissions).toHaveBeenCalledTimes(2);
});

it("coalesces probes per path and caches results from the time of completion", async () => {
  let now = 0;
  let path = helperPath;
  const pending = deferred<boolean>();
  const probePermissions = rs
    .fn(async (_path: string) => false)
    .mockReturnValueOnce(pending.promise);
  const settings = createComputerUseSettings(
    () => path,
    () => true,
    {
      probePermissions,
      permissionCacheTtlMs: 10,
      forceCooldownMs: 0,
      now: () => now,
    },
  );
  rs.mocked(existsSync).mockReturnValue(true);
  const first = settings.refreshPermissions();
  now = 20;
  const same = settings.refreshPermissions({ force: true });
  path = "/another/Rome Computer Use.app";
  await settings.refreshPermissions();
  expect(probePermissions.mock.calls).toEqual([[helperPath], [path]]);
  pending.resolve(true);
  await Promise.all([first, same]);
  expect(settings.status().state).toBe("needs_permission");

  path = helperPath;
  now = 29;
  await settings.refreshPermissions();
  expect(probePermissions).toHaveBeenCalledTimes(2);
  expect(settings.status().state).toBe("on");
  now = 30;
  await settings.refreshPermissions();
  expect(probePermissions).toHaveBeenCalledTimes(3);
  expect(settings.status().state).toBe("needs_permission");

  await settings.refreshPermissions({ force: true });
  expect(probePermissions).toHaveBeenCalledTimes(4);
});

it("honors the TTL for window focus and cools down forced activation probes", async () => {
  let now = 0;
  const probePermissions = rs.fn(async () => true);
  rs.mocked(existsSync).mockReturnValue(true);
  const settings = createComputerUseSettings(helperPath, () => true, {
    probePermissions,
    now: () => now,
  });

  await settings.refreshPermissions();
  now = 1_999;
  await settings.refreshPermissions({ force: true });
  expect(probePermissions).toHaveBeenCalledTimes(1);
  now = 2_000;
  await settings.refreshPermissions();
  expect(probePermissions).toHaveBeenCalledTimes(1);
  await settings.refreshPermissions({ force: true });
  expect(probePermissions).toHaveBeenCalledTimes(2);

  settings.invalidatePermissions();
  await settings.refreshPermissions();
  expect(probePermissions).toHaveBeenCalledTimes(3);
  now = 16_999;
  await settings.refreshPermissions();
  expect(probePermissions).toHaveBeenCalledTimes(3);
  now = 17_000;
  await settings.refreshPermissions();
  expect(probePermissions).toHaveBeenCalledTimes(4);
});

it("keeps the previous grant during revalidation and publishes only a changed result", async () => {
  let now = 0;
  const pending = deferred<boolean>();
  const probePermissions = rs
    .fn(async () => true)
    .mockResolvedValueOnce(true)
    .mockReturnValueOnce(pending.promise);
  rs.mocked(existsSync).mockReturnValue(true);
  const settings = createComputerUseSettings(helperPath, () => true, {
    probePermissions,
    permissionCacheTtlMs: 60_000,
    now: () => now,
  });
  const onChange = rs.fn(() => settings.status().state);
  settings.onChange(onChange);
  await settings.refreshPermissions();
  expect(onChange).toHaveReturnedWith("on");
  expect(settings.status().state).toBe("on");

  now = 60_001;
  expect(settings.status()).toMatchObject({ permissionsGranted: true, state: "on" });
  const refresh = settings.refreshPermissions();
  await Promise.resolve();
  expect(probePermissions).toHaveBeenCalledTimes(2);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(settings.status().state).toBe("on");

  pending.resolve(false);
  await refresh;
  expect(onChange).toHaveBeenCalledTimes(2);
  expect(onChange).toHaveLastReturnedWith("needs_permission");
  expect(settings.status().state).toBe("needs_permission");
});

it("keeps the preference off when a pending permission probe succeeds after opt-out", async () => {
  rs.mocked(existsSync).mockReturnValue(true);
  const pending = deferred<boolean>();
  rs.mocked(probeHelperPermissions).mockReturnValueOnce(pending.promise);
  const settings = createComputerUseSettings(helperPath, () => true);
  const refresh = settings.refreshPermissions();
  await Promise.resolve();
  expect(probeHelperPermissions).toHaveBeenCalledTimes(1);
  rs.mocked(isComputerUseOptedIn).mockReturnValue(false);
  pending.resolve(true);
  await refresh;
  expect(settings.status().state).toBe("not_set_up");
  expect(setComputerUseOptIn).not.toHaveBeenCalled();
});

it("shares results and invalidation with a consumer of the same cache", async () => {
  rs.mocked(existsSync).mockReturnValue(true);
  const pending = deferred<boolean>();
  const probe = rs.fn(async () => false).mockReturnValueOnce(pending.promise);
  const permissionCache = hostApi.createHelperPermissionCache({ probe });
  const settings = createComputerUseSettings(helperPath, () => true, { permissionCache });

  const refresh = settings.refreshPermissions();
  const hostCheck = permissionCache.check(helperPath);
  pending.resolve(true);
  await Promise.all([refresh, expect(hostCheck).resolves.toBe(true)]);
  expect(probe).toHaveBeenCalledExactlyOnceWith(helperPath);
  expect(settings.status().state).toBe("on");

  permissionCache.invalidate(helperPath);
  expect(settings.status().state).toBe("needs_permission");
  await expect(permissionCache.check(helperPath)).resolves.toBe(false);
  settings.invalidatePermissions();
  expect(permissionCache.peek(helperPath)).toBeUndefined();
});

it("re-checks permissions when another consumer invalidates the shared cache", async () => {
  rs.mocked(existsSync).mockReturnValue(true);
  const recheck = deferred<boolean>();
  const probe = rs
    .fn<() => Promise<boolean | undefined>>(async () => undefined)
    .mockResolvedValueOnce(true)
    .mockReturnValueOnce(recheck.promise)
    .mockResolvedValueOnce(undefined);
  const permissionCache = hostApi.createHelperPermissionCache({ probe });
  const settings = createComputerUseSettings(helperPath, () => true, { permissionCache });
  const onChange = rs.fn(() => settings.status().state);
  settings.onChange(onChange);

  await settings.refreshPermissions();
  expect(settings.status().state).toBe("on");
  expect(probe).toHaveBeenCalledTimes(1);

  permissionCache.invalidate(helperPath);
  expect(settings.status().state).toBe("needs_permission");
  await Promise.resolve();
  expect(probe).toHaveBeenCalledTimes(2);

  recheck.resolve(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settings.status().state).toBe("on");
  expect(onChange).toHaveLastReturnedWith("on");
  expect(probe).toHaveBeenCalledTimes(2);

  // An undefined probe result populates the cache and must not re-trigger probing.
  permissionCache.invalidate(helperPath);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(probe).toHaveBeenCalledTimes(3);
  expect(settings.status().state).toBe("needs_permission");
});

it("re-checks permissions when a scoped session keeps the last result while invalidating", async () => {
  rs.mocked(existsSync).mockReturnValue(true);
  const recheck = deferred<boolean>();
  const probe = rs
    .fn<() => Promise<boolean | undefined>>(async () => undefined)
    .mockResolvedValueOnce(true)
    .mockReturnValueOnce(recheck.promise);
  const permissionCache = hostApi.createHelperPermissionCache({ probe });
  const settings = createComputerUseSettings(helperPath, () => true, { permissionCache });

  await settings.refreshPermissions();
  expect(settings.status().state).toBe("on");

  permissionCache.invalidate(helperPath, { retainResult: true });
  expect(settings.status().state).toBe("on");
  await Promise.resolve();
  expect(probe).toHaveBeenCalledTimes(2);

  recheck.resolve(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settings.status().state).toBe("needs_permission");
  expect(probe).toHaveBeenCalledTimes(2);
});

it("drops cached grants when the helper disappears", async () => {
  const probePermissions = rs.fn(async () => true);
  const settings = createComputerUseSettings(helperPath, () => true, { probePermissions });
  rs.mocked(existsSync).mockReturnValue(true);
  await settings.refreshPermissions();
  expect(settings.status().state).toBe("on");

  rs.mocked(existsSync).mockReturnValue(false);
  await settings.refreshPermissions();
  expect(settings.status().state).toBe("helper_missing");
  rs.mocked(existsSync).mockReturnValue(true);
  expect(settings.status().state).toBe("needs_permission");
  await settings.refreshPermissions();
  expect(probePermissions).toHaveBeenCalledTimes(2);
  expect(settings.status().state).toBe("on");
});

it.each([
  false,
  undefined,
  new Error("TCC probe failed"),
])("never shows On when the probe returns %s", async (value) => {
  rs.mocked(existsSync).mockReturnValue(true);
  const settings = createComputerUseSettings(helperPath, () => true, {
    probePermissions: () => {
      if (value instanceof Error) throw value;
      return Promise.resolve(value);
    },
  });
  await expect(settings.refreshPermissions()).resolves.toBeUndefined();
  expect(settings.status()).toMatchObject({ permissionsGranted: false, state: "needs_permission" });
});

it("publishes changed status and discards a superseded result", async () => {
  rs.mocked(existsSync).mockReturnValue(true);
  const stale = deferred<boolean>();
  const settings = createComputerUseSettings(helperPath, () => true, {
    probePermissions: rs.fn(async () => true).mockReturnValueOnce(stale.promise),
  });
  const listener = rs.fn(() => settings.status().state);
  const off = settings.onChange(listener);
  const first = settings.refreshPermissions();
  await Promise.resolve();
  settings.invalidatePermissions();
  await settings.refreshPermissions();
  stale.resolve(false);
  await first;
  expect(settings.status().state).toBe("on");
  expect(listener.mock.results.map(({ value }) => value)).toEqual(["on"]);
  settings.invalidatePermissions();
  expect(listener.mock.results.map(({ value }) => value)).toEqual(["on", "needs_permission"]);
  off();
  await settings.refreshPermissions();
  expect(listener).toHaveBeenCalledTimes(2);
});

it.each([
  "guide",
  "system settings",
] as const)("invalidates permission status and refreshes without waiting after opening %s", async (surface) => {
  rs.mocked(existsSync).mockReturnValue(true);
  const finished = deferred<void>();
  const probe = deferred<boolean>();
  rs.mocked(probeHelperPermissions).mockResolvedValueOnce(true).mockReturnValueOnce(probe.promise);
  if (surface === "guide") rs.mocked(launchPermissionSetup).mockReturnValueOnce(finished.promise);
  else {
    rs.mocked(launchPermissionSetup).mockRejectedValueOnce(new Error("helper launch failed"));
    rs.mocked(shell.openExternal).mockReturnValueOnce(finished.promise);
  }
  const settings = createComputerUseSettings(helperPath, () => true, { getLocale: () => "ja" });
  await settings.refreshPermissions();
  expect(settings.status().state).toBe("on");
  const opening = settings.open("screenRecording");
  expect(settings.status().state).toBe("needs_permission");
  expect(launchPermissionSetup).toHaveBeenCalledWith({
    appPath: helperPath,
    pane: "screen-recording",
    locale: "ja",
  });
  finished.resolve();
  await opening;
  expect(probeHelperPermissions).toHaveBeenCalledTimes(2);
  expect(settings.status().state).toBe("needs_permission");
  probe.resolve(true);
  await settings.refreshPermissions();
  expect(settings.status().state).toBe("on");
});

it("keeps startup, focus and cache invalidation passive until opt-in", async () => {
  let optedIn = false;
  const ensureHelper = rs.fn(async () => true);
  const probe = rs.fn(async () => true);
  const permissionCache = hostApi.createHelperPermissionCache({ probe });
  const settings = createComputerUseSettings(helperPath, () => true, {
    isOptedIn: () => optedIn,
    setOptedIn: (value, source) => {
      expect(source).toBe("tray");
      optedIn = value;
    },
    helperAvailable: () => true,
    ensureHelper,
    permissionCache,
  });
  rs.mocked(existsSync).mockReturnValue(true);
  permissionCache.invalidate(helperPath);
  settings.refreshForLifecycle();
  settings.refreshForLifecycle({ activate: true });
  await settings.refreshPermissions({ force: true });
  expect(settings.status()).toMatchObject({
    state: "not_set_up",
    optedIn: false,
    permissionsGranted: false,
  });
  expect(ensureHelper).not.toHaveBeenCalled();
  expect(probe).not.toHaveBeenCalled();
  expect(launchPermissionSetup).not.toHaveBeenCalled();

  rs.mocked(launchPermissionSetup).mockImplementation(async () => {
    expect(settings.optedIn).toBe(true);
  });
  await settings.setup();
  await settings.refreshPermissions();
  expect(settings.status()).toMatchObject({ state: "on", optedIn: true });
  expect(ensureHelper).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledExactlyOnceWith(helperPath);
});

it("keeps focus non-blocking and only activation with missing permissions bypasses the TTL", async () => {
  let now = 0;
  const pending = deferred<boolean>();
  const probePermissions = rs.fn(async () => false).mockReturnValueOnce(pending.promise);
  rs.mocked(existsSync).mockReturnValue(true);
  const settings = createComputerUseSettings(helperPath, () => true, {
    probePermissions,
    now: () => now,
  });
  const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
  expect(settings.refreshForLifecycle()).toBeUndefined();
  expect(probePermissions).not.toHaveBeenCalled();
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(1);
  expect(settings.status().state).toBe("needs_permission");
  pending.resolve(false);
  await settle();

  now = 1_999;
  settings.refreshForLifecycle({ activate: true });
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(1);
  now = 2_000;
  settings.refreshForLifecycle();
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(1);
  probePermissions.mockResolvedValueOnce(true);
  settings.refreshForLifecycle({ activate: true });
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(2);
  expect(settings.status().state).toBe("on");

  now = 4_000;
  settings.refreshForLifecycle({ activate: true });
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(2);
  now = 17_000;
  settings.refreshForLifecycle();
  await settle();
  expect(probePermissions).toHaveBeenCalledTimes(3);
});

it("does not re-probe on shared cache invalidation after an opt-out", async () => {
  let optedIn = true;
  const probe = rs.fn(async () => true);
  const permissionCache = hostApi.createHelperPermissionCache({ probe });
  rs.mocked(existsSync).mockReturnValue(true);
  const settings = createComputerUseSettings(helperPath, () => true, {
    isOptedIn: () => optedIn,
    permissionCache,
  });
  await settings.refreshPermissions();
  optedIn = false;
  permissionCache.invalidate(helperPath);
  await settings.refreshPermissions();
  expect(probe).toHaveBeenCalledTimes(1);
  expect(settings.status()).toMatchObject({ state: "not_set_up", permissionsGranted: false });
});
