import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { afterEach, beforeEach, expect, it, rs } from "@rstest/core";
import {
  BrowserWindow,
  ipcMain,
  Notification,
  shell,
  systemPreferences,
  type IpcMainInvokeEvent,
} from "electron";
import { createComputerUseSettings } from "../computer-use-settings";
import { ONBOARDING_URL } from "../ipc-trust";
import { registerMacPermissionHandlers, watchMacPermissions } from "./index";

import * as fs from "node:fs" with { rstest: "importActual" };

rs.mock("node:fs", () => ({ ...fs, existsSync: rs.fn() }));
rs.mock("electron", () => ({
  BrowserWindow: { fromWebContents: rs.fn() },
  ipcMain: { handle: rs.fn() },
  Notification: { isSupported: rs.fn() },
  shell: { openExternal: rs.fn() },
  systemPreferences: {
    isTrustedAccessibilityClient: rs.fn(),
    getMediaAccessStatus: rs.fn(),
    askForMediaAccess: rs.fn(),
  },
}));

function setup({ optedIn = false, cached }: { optedIn?: boolean; cached?: boolean } = {}) {
  const preferences = new Map<string, string>();
  const settings = {
    read: rs.fn((key: string) => preferences.get(key) ?? null),
    write: rs.fn((key: string, value: string) => {
      preferences.set(key, value);
    }),
  };
  const unsubscribe = rs.fn();
  const computerUse = {
    status: rs.fn(() => ({
      enabled: true,
      optedIn,
      helperPresent: true,
      permissionsGranted: cached === true,
      state: !optedIn
        ? ("not_set_up" as const)
        : cached
          ? ("on" as const)
          : ("needs_permission" as const),
    })),
    cachedPermissions: rs.fn(() => cached),
    forceRefreshDelay: rs.fn(() => 0),
    setup: rs.fn(async () => {
      optedIn = true;
    }),
    refreshPermissions: rs.fn(async () => {}),
    onChange: rs.fn(() => unsubscribe),
  };
  return {
    settings,
    computerUse,
    unsubscribe,
    grantComputerUse() {
      cached = true;
    },
  };
}

beforeEach(() => {
  rs.useFakeTimers();
  rs.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue("not-determined");
  rs.mocked(systemPreferences.isTrustedAccessibilityClient).mockReturnValue(false);
  rs.mocked(shell.openExternal).mockResolvedValue(undefined);
});
afterEach(() => {
  rs.clearAllMocks();
  rs.useRealTimers();
});

it("reads without prompting or touching the Computer Use helper before opt-in", () => {
  const { settings, computerUse } = setup();
  const watch = watchMacPermissions(settings, computerUse, rs.fn());
  expect(watch.getAll()).toEqual({
    notifications: "unknown",
    notificationsPreference: true,
    microphone: "off",
    shareSelection: "off",
    computerUse: "off",
  });
  watch.onFocus();
  expect(computerUse.cachedPermissions).not.toHaveBeenCalled();
  expect(computerUse.forceRefreshDelay).not.toHaveBeenCalled();
  expect(computerUse.refreshPermissions).not.toHaveBeenCalled();
  expect(computerUse.setup).not.toHaveBeenCalled();
  expect(settings.write).not.toHaveBeenCalled();
  expect(systemPreferences.askForMediaAccess).not.toHaveBeenCalled();
  expect(systemPreferences.isTrustedAccessibilityClient).not.toHaveBeenCalled();
  expect(Notification.isSupported).not.toHaveBeenCalled();
  watch.dispose();
});

it("requests notification authorization and keeps notifications on across requests", async () => {
  const { settings, computerUse } = setup();
  const changed = rs.fn();
  const watch = watchMacPermissions(settings, computerUse, changed);
  settings.write("notifications.enabled", "false");
  expect(watch.getAll().notificationsPreference).toBe(false);
  expect(Notification.isSupported).not.toHaveBeenCalled();
  await watch.request("notifications");
  expect(settings.read("notifications.enabled")).toBe("true");
  expect(Notification.isSupported).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenLastCalledWith(
    expect.objectContaining({
      notifications: "unknown",
      notificationsPreference: true,
    }),
  );
  await watch.request("notifications");
  expect(watch.getAll()).toMatchObject({
    notifications: "unknown",
    notificationsPreference: true,
  });
  expect(settings.write).toHaveBeenLastCalledWith("notifications.enabled", "true");
  expect(Notification.isSupported).toHaveBeenCalledTimes(2);
  watch.dispose();
});

it("re-reads the microphone grant and sends grant changes to System Settings", async () => {
  const { settings, computerUse } = setup();
  const changed = rs.fn();
  const watch = watchMacPermissions(settings, computerUse, changed);
  rs.mocked(systemPreferences.askForMediaAccess).mockImplementation(async () => {
    rs.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue("denied");
    return false;
  });
  await watch.request("microphone");
  expect(systemPreferences.askForMediaAccess).toHaveBeenCalledWith("microphone");
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ microphone: "denied" }));
  await watch.request("microphone");
  expect(shell.openExternal).toHaveBeenLastCalledWith(
    expect.stringContaining("Privacy_Microphone"),
  );
  rs.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue("granted");
  watch.onFocus();
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ microphone: "on" }));
  await watch.request("microphone");
  expect(shell.openExternal).toHaveBeenCalledTimes(2);
  expect(systemPreferences.askForMediaAccess).toHaveBeenCalledTimes(1);
  watch.dispose();
});

it("watches Accessibility until granted and rechecks on focus", async () => {
  const { settings, computerUse } = setup();
  const changed = rs.fn();
  const watch = watchMacPermissions(settings, computerUse, changed);
  await watch.request("shareSelection");
  expect(systemPreferences.isTrustedAccessibilityClient).toHaveBeenNthCalledWith(1, true);
  expect(watch.getAll().shareSelection).toBe("waiting");
  rs.mocked(systemPreferences.isTrustedAccessibilityClient).mockReturnValue(true);
  rs.mocked(systemPreferences.isTrustedAccessibilityClient).mockClear();
  watch.onFocus();
  expect(systemPreferences.isTrustedAccessibilityClient).toHaveBeenCalledExactlyOnceWith(false);
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ shareSelection: "on" }));
  expect(rs.getTimerCount()).toBe(0);

  rs.mocked(systemPreferences.isTrustedAccessibilityClient).mockReturnValue(false);
  await watch.openSystemSettings("shareSelection");
  await rs.advanceTimersByTimeAsync(180_000);
  expect(watch.getAll().shareSelection).toBe("denied");
  expect(rs.getTimerCount()).toBe(0);
  expect(settings.write).not.toHaveBeenCalled();
  watch.dispose();
});

it("runs the Computer Use guide on opt-in and stops polling when both grants are ready", async () => {
  const { settings, computerUse, unsubscribe, grantComputerUse } = setup();
  const changed = rs.fn();
  const watch = watchMacPermissions(settings, computerUse, changed);
  await watch.request("computerUse");
  expect(watch.getAll().computerUse).toBe("waiting");
  expect(computerUse.setup).toHaveBeenCalledTimes(1);
  await rs.advanceTimersByTimeAsync(3_000);
  expect(computerUse.refreshPermissions).toHaveBeenCalledExactlyOnceWith({ force: true });
  grantComputerUse();
  await rs.advanceTimersByTimeAsync(6_000);
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ computerUse: "on" }));
  expect(rs.getTimerCount()).toBe(0);
  watch.dispose();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it("bounds Computer Use polling and reopens the guide when access needs to be granted again", async () => {
  const { settings, computerUse } = setup({ optedIn: true, cached: false });
  const watch = watchMacPermissions(settings, computerUse, rs.fn());
  expect(watch.getAll().computerUse).toBe("denied");
  expect(computerUse.refreshPermissions).not.toHaveBeenCalled();

  await watch.openSystemSettings("computerUse");
  const delays = [3_000, 6_000, 12_000, 15_000, 15_000];
  for (const [index, delay] of delays.entries()) {
    await rs.advanceTimersByTimeAsync(delay - 1);
    expect(computerUse.refreshPermissions).toHaveBeenCalledTimes(index);
    await rs.advanceTimersByTimeAsync(1);
    expect(computerUse.refreshPermissions).toHaveBeenCalledTimes(index + 1);
  }
  await rs.advanceTimersByTimeAsync(300_000 - 51_000);
  expect(watch.getAll().computerUse).toBe("denied");
  expect(computerUse.refreshPermissions).toHaveBeenCalledTimes(21);
  expect(rs.getTimerCount()).toBe(0);

  await watch.openSystemSettings("computerUse");
  watch.dispose();
  await rs.advanceTimersByTimeAsync(300_000);
  expect(computerUse.refreshPermissions).toHaveBeenCalledTimes(21);
});

it("allows a single initial check for a Computer Use opt-in with no cached answer", async () => {
  const { settings, computerUse } = setup({ optedIn: true });
  const watch = watchMacPermissions(settings, computerUse, rs.fn());
  expect(watch.getAll().computerUse).toBe("unknown");
  await rs.advanceTimersByTimeAsync(300_000);
  expect(computerUse.refreshPermissions).toHaveBeenCalledExactlyOnceWith({ force: false });
  expect(computerUse.setup).not.toHaveBeenCalled();
  watch.dispose();
});

it("detects a revoked Computer Use grant after focus during the cooldown without another focus", async () => {
  rs.mocked(existsSync).mockReturnValue(true);
  const probePermissions = rs.fn(async () => true);
  const computerUse = createComputerUseSettings("/Rome Computer Use.app", () => true, {
    isOptedIn: () => true,
    probePermissions,
  });
  await computerUse.refreshPermissions();
  const { settings } = setup();
  const changed = rs.fn();
  const watch = watchMacPermissions(settings, computerUse, changed);
  expect(watch.getAll().computerUse).toBe("on");
  probePermissions.mockResolvedValue(false);
  await rs.advanceTimersByTimeAsync(1_999);
  watch.onFocus();
  watch.onFocus();
  expect(rs.getTimerCount()).toBe(1);
  await rs.advanceTimersByTimeAsync(0);
  expect(probePermissions).toHaveBeenCalledTimes(1);
  expect(watch.getAll().computerUse).toBe("on");

  await rs.advanceTimersByTimeAsync(1);
  expect(probePermissions).toHaveBeenCalledTimes(2);
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ computerUse: "denied" }));
  expect(rs.getTimerCount()).toBe(0);
  watch.onFocus();
  await rs.advanceTimersByTimeAsync(0);
  expect(probePermissions).toHaveBeenCalledTimes(2);
  watch.dispose();
  expect(rs.getTimerCount()).toBe(0);
});

it.each([
  "complete",
  "destroyed",
  "hide",
])("cancels Computer Use polling and a queued recheck when onboarding exits or hides (%s)", async (action) => {
  const { settings, computerUse } = setup({ optedIn: true, cached: false });
  computerUse.forceRefreshDelay.mockReturnValue(1_000);
  const window = new EventEmitter();
  rs.mocked(BrowserWindow.fromWebContents).mockReturnValue(
    window as unknown as Electron.BrowserWindow,
  );
  const mainFrame = { url: ONBOARDING_URL };
  const sender = Object.assign(new EventEmitter(), { send: rs.fn(), mainFrame });
  const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
  const stop = registerMacPermissionHandlers(settings, computerUse);
  const invoke = new Map(rs.mocked(ipcMain.handle).mock.calls);
  await invoke.get("macPermissions:request")!(event, "computerUse");
  window.emit("focus");
  expect(rs.getTimerCount()).toBe(2);
  if (action === "complete") stop(event.sender);
  if (action === "destroyed") sender.emit("destroyed");
  if (action === "hide") window.emit("hide");
  expect(rs.getTimerCount()).toBe(0);
  computerUse.forceRefreshDelay.mockReturnValue(0);
  await rs.advanceTimersByTimeAsync(3_000);
  expect(computerUse.refreshPermissions).not.toHaveBeenCalled();
  stop(event.sender);
});

it("validates permission IPC in the main process and stops watching when its window hides", async () => {
  const { settings, computerUse } = setup();
  const window = new EventEmitter();
  rs.mocked(BrowserWindow.fromWebContents).mockReturnValue(
    window as unknown as Electron.BrowserWindow,
  );
  const mainFrame = { url: ONBOARDING_URL };
  const sender = Object.assign(new EventEmitter(), { send: rs.fn(), mainFrame });
  const local = {
    sender,
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
  const remote = {
    sender,
    senderFrame: { url: "https://ray.romeos.cc" },
  } as unknown as IpcMainInvokeEvent;
  const dispose = registerMacPermissionHandlers(settings, computerUse);
  const invoke = new Map(rs.mocked(ipcMain.handle).mock.calls);
  const getAll = invoke.get("macPermissions:getAll")!;
  const request = invoke.get("macPermissions:request")!;
  const open = invoke.get("macPermissions:openSystemSettings")!;
  expect(() => getAll(remote)).toThrow("not available");
  expect(() => request(remote, "computerUse")).toThrow("not available");
  expect(() => open(remote, "computerUse")).toThrow("not available");
  const subframe = {
    sender,
    senderFrame: { url: ONBOARDING_URL },
  } as unknown as IpcMainInvokeEvent;
  expect(() => getAll(subframe)).toThrow("not available");
  expect(() => request(subframe, "computerUse")).toThrow("not available");
  expect(() => open(subframe, "computerUse")).toThrow("not available");
  for (const url of [
    ONBOARDING_URL.replace("onboarding.html", "settings.html"),
    "file:///tmp/onboarding.html",
  ]) {
    mainFrame.url = url;
    expect(() => getAll(local)).toThrow("not available");
    expect(() => request(local, "computerUse")).toThrow("not available");
    expect(() => open(local, "computerUse")).toThrow("not available");
  }
  mainFrame.url = ONBOARDING_URL;
  expect(() => getAll(local, "computerUse")).toThrow();
  expect(() => request(local, "unknown")).toThrow();
  expect(() => open(local, ["computerUse"])).toThrow();
  expect(computerUse.setup).not.toHaveBeenCalled();

  expect(getAll(local)).toMatchObject({ computerUse: "off" });
  await request(local, "computerUse");
  expect(sender.send).toHaveBeenLastCalledWith(
    "macPermissions:changed",
    expect.objectContaining({ computerUse: "waiting" }),
  );
  window.emit("hide");
  await rs.advanceTimersByTimeAsync(3_000);
  expect(computerUse.refreshPermissions).not.toHaveBeenCalled();
  dispose(local.sender);
  expect(window.listenerCount("focus")).toBe(0);
  expect(window.listenerCount("show")).toBe(0);
  expect(sender.listenerCount("did-start-navigation")).toBe(0);
});

it("remembers the Accessibility request when the onboarding watch is recreated", async () => {
  const { settings, computerUse } = setup();
  rs.mocked(BrowserWindow.fromWebContents).mockReturnValue(
    new EventEmitter() as unknown as Electron.BrowserWindow,
  );
  const mainFrame = { url: ONBOARDING_URL };
  const sender = Object.assign(new EventEmitter(), { send: rs.fn(), mainFrame });
  const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
  const dispose = registerMacPermissionHandlers(settings, computerUse);
  const invoke = new Map(rs.mocked(ipcMain.handle).mock.calls);
  const getAll = invoke.get("macPermissions:getAll")!;
  expect(getAll(event)).toMatchObject({ shareSelection: "off" });
  expect(systemPreferences.isTrustedAccessibilityClient).not.toHaveBeenCalled();

  rs.mocked(systemPreferences.isTrustedAccessibilityClient).mockReturnValue(true);
  await invoke.get("macPermissions:request")!(event, "shareSelection");
  expect(sender.send).toHaveBeenLastCalledWith(
    "macPermissions:changed",
    expect.objectContaining({ shareSelection: "on" }),
  );
  expect(rs.getTimerCount()).toBe(0);
  dispose(event.sender);
  expect(getAll(event)).toMatchObject({ shareSelection: "on" });
  dispose(event.sender);
});
