import { launchPermissionSetup, probeHelperPermissions } from "@rome-os/node-core/host";
import { shell } from "electron";
import { beforeEach, expect, it, rs } from "@rstest/core";
import type { SettingsAccess } from "./app-shims/store";
import { COMPUTER_USE_REQUESTED_KEY, createComputerUseSettings } from "./computer-use-settings";

import * as hostApi from "@rome-os/node-core/host" with { rstest: "importActual" };

rs.mock("@rome-os/node-core/host", () => ({
  ...hostApi,
  launchPermissionSetup: rs.fn(),
  probeHelperPermissions: rs.fn(),
}));
rs.mock("electron", () => ({
  shell: { openExternal: rs.fn() },
}));

const helperPath = "/Applications/Rome.app/Contents/MacOS/rome-computer-use";
let present = true;
let store: SettingsAccess & { values: Map<string, string> };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

/** Computer Use settings over an in-memory store, with the helper present and set up by default. */
function create(
  enabled: () => boolean,
  options: Omit<NonNullable<Parameters<typeof createComputerUseSettings>[2]>, "settings"> = {},
) {
  return createComputerUseSettings(helperPath, enabled, {
    available: () => present,
    settings: store,
    ...options,
  });
}

beforeEach(() => {
  rs.resetAllMocks();
  present = true;
  const values = new Map<string, string>([[COMPUTER_USE_REQUESTED_KEY, "true"]]);
  store = {
    values,
    read: (key) => values.get(key) ?? null,
    write: (key, value) => {
      values.set(key, value);
    },
  };
});

it("reads the choice and the helper's presence passively", () => {
  let enabled = false;
  const { status } = create(() => enabled);
  present = false;
  expect(status()).toEqual({
    enabled: false,
    helperPresent: false,
    optedIn: true,
    permissionResult: undefined,
    permissionsGranted: false,
    state: "off",
  });
  enabled = true;
  expect(status().state).toBe("unavailable");
  present = true;
  expect(status()).toEqual({
    enabled: true,
    helperPresent: true,
    optedIn: true,
    permissionResult: undefined,
    permissionsGranted: false,
    state: "needs_permission",
  });
  store.values.delete(COMPUTER_USE_REQUESTED_KEY);
  expect(status().state).toBe("not_set_up");
  expect(shell.openExternal).not.toHaveBeenCalled();
  expect(launchPermissionSetup).not.toHaveBeenCalled();
});

it("records the choice and opens the same guide for full and focused setup", async () => {
  store.values.delete(COMPUTER_USE_REQUESTED_KEY);
  const { setup, open } = create(() => false);
  await setup();
  expect(store.values.get(COMPUTER_USE_REQUESTED_KEY)).toBe("true");
  await open("accessibility");
  await open("screenRecording");
  expect(launchPermissionSetup).toHaveBeenNthCalledWith(1, { helperPath });
  expect(launchPermissionSetup).toHaveBeenNthCalledWith(2, { helperPath, pane: "accessibility" });
  expect(launchPermissionSetup).toHaveBeenNthCalledWith(3, {
    helperPath,
    pane: "screen-recording",
  });
  expect(shell.openExternal).not.toHaveBeenCalled();
});

it("opens the macOS privacy pane when the helper is missing or fails to launch", async () => {
  const { setup, open } = create(() => false);
  present = false;
  await setup();
  await open("accessibility");
  expect(launchPermissionSetup).not.toHaveBeenCalled();
  present = true;
  rs.mocked(launchPermissionSetup).mockRejectedValueOnce(new Error("console unavailable"));
  await setup();
  rs.mocked(launchPermissionSetup).mockRejectedValueOnce(new Error("spawn failed"));
  await open("screenRecording");
  expect(launchPermissionSetup).toHaveBeenCalledTimes(2);
  expect(rs.mocked(shell.openExternal).mock.calls.map(([url]) => url)).toEqual([
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  ]);
});

it("probes the helper only while enabled and present", async () => {
  let enabled = false;
  const status = create(() => enabled);
  present = false;
  await status.refreshPermissions();
  enabled = true;
  await status.refreshPermissions();
  expect(probeHelperPermissions).not.toHaveBeenCalled();
  expect(status.status().state).toBe("unavailable");

  present = true;
  rs.mocked(probeHelperPermissions).mockResolvedValue(true);
  await status.refreshPermissions();
  expect(probeHelperPermissions).toHaveBeenCalledExactlyOnceWith(helperPath);
  expect(status.status()).toMatchObject({ permissionsGranted: true, state: "on" });

  enabled = false;
  await status.refreshPermissions();
  expect(status.status().state).toBe("off");
  enabled = true;
  await status.refreshPermissions();
  expect(probeHelperPermissions).toHaveBeenCalledTimes(2);
});

it("coalesces probes and caches results from the time of completion", async () => {
  let now = 0;
  const pending = deferred<boolean>();
  const probePermissions = rs
    .fn(async (_path: string) => false)
    .mockReturnValueOnce(pending.promise);
  const computerUse = create(() => true, {
    probePermissions,
    permissionCacheTtlMs: 10,
    forceCooldownMs: 0,
    now: () => now,
  });
  const first = computerUse.refreshPermissions();
  now = 20;
  const same = computerUse.refreshPermissions({ force: true });
  expect(probePermissions.mock.calls).toEqual([]);
  pending.resolve(true);
  await Promise.all([first, same]);
  expect(probePermissions.mock.calls).toEqual([[helperPath]]);
  expect(computerUse.status().state).toBe("on");
  now = 29;
  await computerUse.refreshPermissions();
  expect(probePermissions).toHaveBeenCalledTimes(1);
  now = 30;
  await computerUse.refreshPermissions();
  expect(probePermissions).toHaveBeenCalledTimes(2);
  expect(computerUse.status().state).toBe("needs_permission");
  await computerUse.refreshPermissions({ force: true });
  expect(probePermissions).toHaveBeenCalledTimes(3);
});

it("honors the TTL for window focus and cools down forced activation probes", async () => {
  let now = 0;
  const probePermissions = rs.fn(async () => true);
  const settings = create(() => true, {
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
  const settings = create(() => true, {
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
  const pending = deferred<boolean>();
  rs.mocked(probeHelperPermissions).mockReturnValueOnce(pending.promise);
  const settings = create(() => true);
  const refresh = settings.refreshPermissions();
  await Promise.resolve();
  expect(probeHelperPermissions).toHaveBeenCalledTimes(1);
  store.values.set(COMPUTER_USE_REQUESTED_KEY, "false");
  pending.resolve(true);
  await refresh;
  expect(settings.status().state).toBe("not_set_up");
});

it("shares results and invalidation with a consumer of the same cache", async () => {
  const pending = deferred<boolean>();
  const probe = rs.fn(async () => false).mockReturnValueOnce(pending.promise);
  const permissionCache = hostApi.createHelperPermissionCache({ probe });
  const settings = create(() => true, { permissionCache });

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
  const recheck = deferred<boolean>();
  const probe = rs
    .fn<() => Promise<boolean | undefined>>(async () => undefined)
    .mockResolvedValueOnce(true)
    .mockReturnValueOnce(recheck.promise)
    .mockResolvedValueOnce(undefined);
  const permissionCache = hostApi.createHelperPermissionCache({ probe });
  const settings = create(() => true, { permissionCache });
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

it("drops cached grants when the helper stops being available", async () => {
  const probePermissions = rs.fn(async () => true);
  const settings = create(() => true, { probePermissions });
  await settings.refreshPermissions();
  expect(settings.status().state).toBe("on");

  present = false;
  await settings.refreshPermissions();
  expect(settings.status().state).toBe("unavailable");
  present = true;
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
  const settings = create(() => true, {
    probePermissions: () => {
      if (value instanceof Error) throw value;
      return Promise.resolve(value);
    },
  });
  await expect(settings.refreshPermissions()).resolves.toBeUndefined();
  expect(settings.status()).toMatchObject({ permissionsGranted: false, state: "needs_permission" });
});

it("publishes changed status and discards a superseded result", async () => {
  const stale = deferred<boolean>();
  const settings = create(() => true, {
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
  const finished = deferred<void>();
  const probe = deferred<boolean>();
  rs.mocked(probeHelperPermissions).mockResolvedValueOnce(true).mockReturnValueOnce(probe.promise);
  if (surface === "guide") rs.mocked(launchPermissionSetup).mockReturnValueOnce(finished.promise);
  else {
    rs.mocked(launchPermissionSetup).mockRejectedValueOnce(new Error("helper launch failed"));
    rs.mocked(shell.openExternal).mockReturnValueOnce(finished.promise);
  }
  const settings = create(() => true, { getLocale: () => "ja" });
  await settings.refreshPermissions();
  expect(settings.status().state).toBe("on");
  const opening = settings.open("screenRecording");
  expect(settings.status().state).toBe("needs_permission");
  expect(launchPermissionSetup).toHaveBeenCalledWith({
    helperPath,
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

it("keeps startup, focus and cache invalidation passive until the person sets it up", async () => {
  store.values.delete(COMPUTER_USE_REQUESTED_KEY);
  const probe = rs.fn(async () => true);
  const permissionCache = hostApi.createHelperPermissionCache({ probe });
  const settings = create(() => true, { permissionCache });
  permissionCache.invalidate(helperPath);
  settings.refreshForLifecycle();
  settings.refreshForLifecycle({ activate: true });
  await settings.refreshPermissions({ force: true });
  expect(settings.status()).toMatchObject({
    state: "not_set_up",
    optedIn: false,
    permissionsGranted: false,
  });
  expect(probe).not.toHaveBeenCalled();
  expect(launchPermissionSetup).not.toHaveBeenCalled();

  rs.mocked(launchPermissionSetup).mockImplementation(async () => {
    expect(settings.optedIn).toBe(true);
  });
  await settings.setup();
  await settings.refreshPermissions();
  expect(settings.status()).toMatchObject({ state: "on", optedIn: true });
  expect(probe).toHaveBeenCalledExactlyOnceWith(helperPath);
});

it("keeps focus non-blocking and only activation with missing permissions bypasses the TTL", async () => {
  let now = 0;
  const pending = deferred<boolean>();
  const probePermissions = rs.fn(async () => false).mockReturnValueOnce(pending.promise);
  const settings = create(() => true, {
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
  const probe = rs.fn(async () => true);
  const permissionCache = hostApi.createHelperPermissionCache({ probe });
  const settings = create(() => true, { permissionCache });
  await settings.refreshPermissions();
  settings.setOptedIn(false);
  permissionCache.invalidate(helperPath);
  await settings.refreshPermissions();
  expect(probe).toHaveBeenCalledTimes(1);
  expect(settings.status()).toMatchObject({ state: "not_set_up", permissionsGranted: false });
});
