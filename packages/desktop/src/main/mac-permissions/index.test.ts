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
import { SHARE_SELECTION_REQUESTED_KEY } from "../share-shortcut/state";
import { registerMacPermissionHandlers, watchMacPermissions } from "./index";

import * as fs from "node:fs" with { rstest: "importActual" };

rs.mock("node:fs", () => ({ ...fs, existsSync: rs.fn() }));
rs.mock("electron", () => ({
  BrowserWindow: { fromWebContents: rs.fn() },
  ipcMain: { handle: rs.fn(), on: rs.fn() },
  Notification: { isSupported: rs.fn() },
  shell: { openExternal: rs.fn() },
  systemPreferences: {
    isTrustedAccessibilityClient: rs.fn(),
    getMediaAccessStatus: rs.fn(),
    askForMediaAccess: rs.fn(),
  },
}));

function setup({
  enabled = true,
  optedIn = false,
  cached,
  confirmed = cached === true,
}: {
  enabled?: boolean;
  optedIn?: boolean;
  cached?: boolean;
  confirmed?: boolean;
} = {}) {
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
      enabled,
      optedIn,
      helperPresent: true,
      permissionResult: cached,
      permissionsGranted: cached === true,
      state: !enabled
        ? ("off" as const)
        : !optedIn
          ? ("not_set_up" as const)
          : cached
            ? ("on" as const)
            : ("needs_permission" as const),
    })),
    grantConfirmed: rs.fn(() => confirmed),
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
      confirmed = true;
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
    notificationsRequested: false,
    microphone: "off",
    shareSelection: "off",
    computerUse: "off",
    computerUseDeviceEnabled: true,
    computerUseAvailable: true,
  });
  watch.onFocus();
  expect(computerUse.refreshPermissions).not.toHaveBeenCalled();
  expect(computerUse.setup).not.toHaveBeenCalled();
  expect(settings.write).not.toHaveBeenCalled();
  expect(systemPreferences.askForMediaAccess).not.toHaveBeenCalled();
  expect(systemPreferences.isTrustedAccessibilityClient).not.toHaveBeenCalled();
  expect(Notification.isSupported).not.toHaveBeenCalled();
  watch.dispose();
});

it("remembers the first notification prompt and opens System Settings on a later dashboard request", async () => {
  const { settings, computerUse } = setup();
  const changed = rs.fn();
  const watch = watchMacPermissions(settings, computerUse, changed);
  // An earlier build's in-app switch, left off: macOS decides now.
  settings.write("notifications.enabled", "false");
  expect(watch.getAll().notificationsPreference).toBe(true);
  expect(Notification.isSupported).not.toHaveBeenCalled();
  await watch.request("notifications");
  expect(settings.read("notifications.enabled")).toBe("false");
  expect(Notification.isSupported).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenLastCalledWith(
    expect.objectContaining({
      notifications: "unknown",
      notificationsPreference: true,
      notificationsRequested: true,
    }),
  );
  const reopened = watchMacPermissions(settings, computerUse, rs.fn());
  expect(reopened.getAll()).toMatchObject({
    notifications: "unknown",
    notificationsPreference: true,
    notificationsRequested: true,
  });
  await reopened.request("notifications", true);
  expect(Notification.isSupported).toHaveBeenCalledTimes(1);
  expect(shell.openExternal).toHaveBeenLastCalledWith(expect.stringContaining("Notifications"));
  reopened.dispose();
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

it("polls Accessibility after an explicit request and reads the persisted grant after restart", async () => {
  const { settings, computerUse } = setup();
  const changed = rs.fn();
  const watch = watchMacPermissions(settings, computerUse, changed);
  await watch.request("shareSelection");
  expect(systemPreferences.isTrustedAccessibilityClient).toHaveBeenNthCalledWith(1, true);
  expect(settings.read(SHARE_SELECTION_REQUESTED_KEY)).toBe("true");
  expect(watch.getAll().shareSelection).toBe("waiting");
  rs.mocked(systemPreferences.isTrustedAccessibilityClient).mockReturnValue(true);
  rs.mocked(systemPreferences.isTrustedAccessibilityClient).mockClear();
  await rs.advanceTimersByTimeAsync(3_000);
  expect(systemPreferences.isTrustedAccessibilityClient).toHaveBeenCalledExactlyOnceWith(false);
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ shareSelection: "on" }));
  expect(rs.getTimerCount()).toBe(0);
  watch.dispose();

  const reopened = watchMacPermissions(settings, computerUse, changed);
  expect(reopened.getAll().shareSelection).toBe("on");
  rs.mocked(systemPreferences.isTrustedAccessibilityClient).mockReturnValue(false);
  rs.mocked(systemPreferences.isTrustedAccessibilityClient).mockClear();
  reopened.onFocus();
  expect(systemPreferences.isTrustedAccessibilityClient).toHaveBeenCalledExactlyOnceWith(false);
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ shareSelection: "denied" }));
  await reopened.openSystemSettings("shareSelection");
  expect(reopened.getAll().shareSelection).toBe("waiting");
  await rs.advanceTimersByTimeAsync(180_000);
  expect(reopened.getAll().shareSelection).toBe("denied");
  expect(rs.getTimerCount()).toBe(0);
  reopened.dispose();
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
  const { settings, computerUse } = setup({ optedIn: true, cached: false, confirmed: true });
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

it("returns to off when the first grant expires or fails", async () => {
  const { settings, computerUse } = setup({ optedIn: true, cached: false });
  const watch = watchMacPermissions(settings, computerUse, rs.fn());
  expect(watch.getAll().computerUse).toBe("off");
  await watch.request("computerUse");
  await rs.advanceTimersByTimeAsync(299_999);
  expect(watch.getAll().computerUse).toBe("waiting");
  await rs.advanceTimersByTimeAsync(1);
  expect(watch.getAll().computerUse).toBe("off");

  computerUse.setup.mockRejectedValueOnce(new Error("Could not open the guide"));
  await expect(watch.request("computerUse")).rejects.toThrow("Could not open the guide");
  expect(watch.getAll().computerUse).toBe("off");
  expect(rs.getTimerCount()).toBe(0);
  watch.dispose();
});

it("persists a confirmed grant and publishes denied on revocation after restart", async () => {
  rs.mocked(existsSync).mockReturnValue(true);
  const { settings } = setup();
  const probePermissions = rs.fn(async () => true);
  let enabled = true;
  settings.write("computerUse.requested", "true");
  const options = { probePermissions, settings, available: () => true };
  const helperPath = "/Rome.app/Contents/MacOS/rome-computer-use";
  const computerUse = createComputerUseSettings(helperPath, () => true, options);
  await computerUse.refreshPermissions();
  const changed = rs.fn();
  const watch = watchMacPermissions(settings, computerUse, changed);
  expect(watch.getAll().computerUse).toBe("on");
  probePermissions.mockResolvedValue(false);
  await rs.advanceTimersByTimeAsync(2_000);
  await computerUse.refreshPermissions({ force: true });
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ computerUse: "denied" }));
  watch.dispose();

  const restarted = createComputerUseSettings(helperPath, () => enabled, options);
  const afterRestart = watchMacPermissions(settings, restarted, changed);
  expect(afterRestart.getAll().computerUse).toBe("unknown");
  await restarted.refreshPermissions();
  expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ computerUse: "denied" }));
  enabled = false;
  await restarted.refreshPermissions();
  expect(afterRestart.getAll().computerUse).toBe("off");
  enabled = true;
  expect(afterRestart.getAll().computerUse).toBe("unknown");
  await restarted.refreshPermissions();
  restarted.setOptedIn(false);
  expect(afterRestart.getAll().computerUse).toBe("off");
  restarted.setOptedIn(true);
  expect(afterRestart.getAll().computerUse).toBe("unknown");
  await restarted.refreshPermissions();
  expect(afterRestart.getAll().computerUse).toBe("denied");
  expect(settings.write.mock.calls.filter(([key]) => key === "computerUse.grantConfirmed")).toEqual(
    [["computerUse.grantConfirmed", "true"]],
  );
  afterRestart.dispose();
});

it("keeps waiting across blur, hide and navigation and resumes updates in the dashboard", async () => {
  const { settings, computerUse, grantComputerUse } = setup();
  const window = new EventEmitter();
  rs.mocked(BrowserWindow.fromWebContents).mockReturnValue(
    window as unknown as Electron.BrowserWindow,
  );
  const mainFrame = { url: ONBOARDING_URL, parent: null };
  const sender = Object.assign(new EventEmitter(), { send: rs.fn(), mainFrame });
  const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
  const origin = "https://ray.romeos.cc";
  const stop = registerMacPermissionHandlers(settings, computerUse, () => origin);
  const invoke = new Map(rs.mocked(ipcMain.handle).mock.calls);
  await invoke.get("macPermissions:request")!(event, "computerUse");

  window.emit("blur");
  window.emit("hide");
  await rs.advanceTimersByTimeAsync(3_000);
  expect(invoke.get("macPermissions:getAll")!(event)).toMatchObject({ computerUse: "waiting" });

  sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  mainFrame.url = `${origin}/settings/this-mac`;
  sender.send.mockClear();
  await rs.advanceTimersByTimeAsync(6_000);
  expect(sender.send).not.toHaveBeenCalled();
  expect(invoke.get("macPermissions:getAll")!(event)).toMatchObject({ computerUse: "waiting" });

  grantComputerUse();
  await rs.advanceTimersByTimeAsync(12_000);
  expect(sender.send).toHaveBeenLastCalledWith(
    "macPermissions:changed",
    expect.objectContaining({ computerUse: "on" }),
  );
  stop(event.sender);
});

it("reads, subscribes and handles focus and show without probing or prompting in the dashboard", async () => {
  const { settings, computerUse } = setup({ optedIn: true });
  const window = new EventEmitter();
  rs.mocked(BrowserWindow.fromWebContents).mockReturnValue(
    window as unknown as Electron.BrowserWindow,
  );
  let origin = "https://ray.romeos.cc";
  const mainFrame = { url: `${origin}/settings/this-mac`, parent: null };
  const sender = Object.assign(new EventEmitter(), { send: rs.fn(), mainFrame });
  const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
  const stop = registerMacPermissionHandlers(settings, computerUse, () => origin);
  const invoke = new Map(rs.mocked(ipcMain.handle).mock.calls);
  const getAll = invoke.get("macPermissions:getAll")!;
  expect(getAll(event)).toMatchObject({
    computerUse: "unknown",
    notifications: "unknown",
    notificationsRequested: false,
  });
  window.emit("focus");
  window.emit("show");
  expect(sender.send).toHaveBeenCalledWith(
    "macPermissions:changed",
    expect.objectContaining({ shareSelection: "off" }),
  );
  await rs.advanceTimersByTimeAsync(300_000);
  expect(computerUse.refreshPermissions).not.toHaveBeenCalled();
  expect(computerUse.setup).not.toHaveBeenCalled();
  expect(systemPreferences.isTrustedAccessibilityClient).not.toHaveBeenCalled();
  expect(systemPreferences.askForMediaAccess).not.toHaveBeenCalled();
  expect(Notification.isSupported).not.toHaveBeenCalled();

  await invoke.get("macPermissions:request")!(event, "notifications");
  expect(Notification.isSupported).toHaveBeenCalledTimes(1);
  expect(getAll(event)).toMatchObject({ notificationsRequested: true });
  expect(shell.openExternal).not.toHaveBeenCalled();
  await invoke.get("macPermissions:openSystemSettings")!(event, "notifications");
  expect(shell.openExternal).toHaveBeenLastCalledWith(expect.stringContaining("Notifications"));

  origin = "https://another.romeos.cc";
  sender.send.mockClear();
  expect(() => getAll(event)).toThrow("not available");
  window.emit("focus");
  expect(sender.send).not.toHaveBeenCalled();
  stop(event.sender);
});

it("validates permission IPC in the main process and detaches destroyed windows", async () => {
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
  const dispose = registerMacPermissionHandlers(
    settings,
    computerUse,
    () => "https://ray.romeos.cc",
  );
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
    ONBOARDING_URL.replace("onboarding.html", "audit.html"),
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
  sender.emit("destroyed");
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
  const dispose = registerMacPermissionHandlers(
    settings,
    computerUse,
    () => "https://ray.romeos.cc",
  );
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

it("treats upgraded installs that completed Mac setup as already prompted for notifications", async () => {
  const { settings, computerUse } = setup();
  settings.write("onboarding.macSetup", "done");
  const watch = watchMacPermissions(settings, computerUse, rs.fn());
  expect(watch.getAll().notificationsRequested).toBe(true);
  await watch.request("notifications", true);
  expect(Notification.isSupported).not.toHaveBeenCalled();
  expect(shell.openExternal).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("Notifications"),
  );
  watch.dispose();
});

it("reports when Computer Use is disabled on the device and skips setup requests", async () => {
  const { settings, computerUse } = setup({ enabled: false });
  const watch = watchMacPermissions(settings, computerUse, rs.fn());
  expect(watch.getAll()).toMatchObject({
    computerUse: "off",
    computerUseDeviceEnabled: false,
  });
  await watch.request("computerUse", true);
  expect(computerUse.setup).not.toHaveBeenCalled();
  expect(watch.getAll().computerUse).toBe("off");
  expect(rs.getTimerCount()).toBe(0);
  watch.dispose();
});
