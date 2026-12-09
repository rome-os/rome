import { afterEach, describe, expect, it, rs } from "@rstest/core";
import type { MacSetupAction } from "../main/mac-onboarding";
import { MAC_PERMISSION_PAGE_ARGUMENT } from "../mac-permissions-bridge";

const exposed = rs.hoisted(() => ({ value: undefined as Record<string, unknown> | undefined }));
const ipcRenderer = rs.hoisted(() => ({
  invoke: rs.fn(),
  on: rs.fn(),
  removeListener: rs.fn(),
  send: rs.fn(),
  sendSync: rs.fn(() => false),
}));
rs.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (_key: string, api: Record<string, unknown>) => {
      exposed.value = api;
    },
  },
  ipcRenderer,
}));

const realPlatform = process.platform;
const realArgv = process.argv;
const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const onboardingUrl = "file:///Applications/Rome.app/src/renderer/onboarding.html";

function setUserActivation(isActive: boolean) {
  Object.defineProperty(globalThis, "navigator", {
    value: { userActivation: { isActive } },
    configurable: true,
    writable: true,
  });
}

async function load(
  protocol: string,
  platform: NodeJS.Platform = "linux",
  href = onboardingUrl,
  isMainFrame = true,
) {
  rs.resetModules();
  Object.defineProperty(process, "platform", { value: platform });
  Object.defineProperty(process, "isMainFrame", { value: isMainFrame, configurable: true });
  process.argv = [...realArgv, MAC_PERMISSION_PAGE_ARGUMENT + onboardingUrl];
  Object.assign(globalThis, {
    location: { protocol, href },
    document: { readyState: "complete", documentElement: { classList: { add: () => {} } } },
  });
  await import("./index");
  return exposed.value!;
}

afterEach(() => {
  rs.clearAllMocks();
  Object.defineProperty(process, "platform", { value: realPlatform });
  Reflect.deleteProperty(process, "isMainFrame");
  process.argv = realArgv;
  Reflect.deleteProperty(globalThis, "location");
  Reflect.deleteProperty(globalThis, "document");
  if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
  else Reflect.deleteProperty(globalThis, "navigator");
});

describe("preload bridge", () => {
  it("requires a local user gesture to enable the device from the Rome page", async () => {
    type Bridge = { setEnabled(value: boolean): Promise<unknown> };
    ipcRenderer.invoke.mockResolvedValue(undefined);
    const remote = (await load("https:", "darwin")).device as Bridge;
    setUserActivation(false);
    await expect(remote.setEnabled(true)).rejects.toThrow(/click/i);
    expect(ipcRenderer.invoke).not.toHaveBeenCalled();
    await remote.setEnabled(false);
    setUserActivation(true);
    await remote.setEnabled(true);
    setUserActivation(false);
    await ((await load("file:", "darwin")).device as Bridge).setEnabled(true);
    expect(ipcRenderer.invoke.mock.calls).toEqual([
      ["device:setEnabled", false],
      ["device:setEnabled", true],
      ["device:setEnabled", true],
    ]);
  });

  it("gives remote pages the limited bridge, including locale writes but no audit access", async () => {
    const remote = await load("https:");
    expect(Object.keys(remote)).toEqual(["device", "microphone", "setAppLocale"]);
    expect(remote.microphone).toBe(true);
    expect(remote.audit).toBeUndefined();
    const setAppLocale = remote.setAppLocale as (tag: string | null) => Promise<void>;
    await setAppLocale("zh-Hant");
    await setAppLocale(null);
    expect(rs.mocked(ipcRenderer.invoke).mock.calls).toEqual([
      ["locale:setAppPreference", "zh-Hant"],
      ["locale:setAppPreference", null],
    ]);
    // Settings, such as the notifications choice, belong to the app's own pages.
    expect(remote.settings).toBeUndefined();
    // The device bridge can open the local audit window, but carries nothing from the log.
    expect(Object.keys(remote.device as object).sort()).toEqual(
      ["get", "onStatus", "openAuditLog", "pickFolder", "setEnabled"].sort(),
    );
  });

  it("adds the Desktop apps bridge on macOS, which carries only adding an app and the share shortcut", async () => {
    const remote = await load("https:", "darwin");
    expect(Object.keys(remote)).toEqual([
      "device",
      "microphone",
      "setAppLocale",
      "apps",
      "quickStartShortcut",
    ]);
    expect(Object.keys(remote.apps as object)).toEqual(["addToDesktop", "useWithShareShortcut"]);
  });

  it("lets the open Rome's Settings read, record and turn off the quick start key on macOS", async () => {
    const remote = await load("https:", "darwin");
    const shortcut = remote.quickStartShortcut as {
      get(): Promise<unknown>;
      record(recording: boolean): Promise<unknown>;
      turnOff(): Promise<unknown>;
      onChange(callback: (shortcut: unknown) => void): () => void;
    };
    await shortcut.get();
    await shortcut.record(true);
    await shortcut.record(false);
    await shortcut.turnOff();
    expect(rs.mocked(ipcRenderer.invoke).mock.calls).toEqual([
      ["quickStart:get"],
      ["quickStart:record", true],
      ["quickStart:record", false],
      ["quickStart:turnOff"],
    ]);

    const seen: unknown[] = [];
    const off = shortcut.onChange((value) => seen.push(value));
    const [channel, listener] = rs.mocked(ipcRenderer.on).mock.calls.at(-1)!;
    expect(channel).toBe("quickStart:changed");
    (listener as (event: unknown, value: unknown) => void)({}, { accelerator: null });
    expect(seen).toEqual([{ accelerator: null }]);
    off();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith("quickStart:changed", listener);
    expect((await load("https:")).quickStartShortcut).toBeUndefined();
  });

  it("gives the app's own pages the audit log and supports initial and live audit locale", async () => {
    const local = await load("file:");
    expect(Object.keys(local.audit as object).sort()).toEqual(
      [
        "content",
        "counts",
        "get",
        "getLocale",
        "list",
        "onLocaleChange",
        "reveal",
        "stats",
        "status",
      ].sort(),
    );
    const audit = local.audit as {
      getLocale(): Promise<string>;
      onLocaleChange(listener: (locale: string) => void): () => void;
    };
    rs.mocked(ipcRenderer.invoke).mockResolvedValueOnce("zh-Hans");
    await expect(audit.getLocale()).resolves.toBe("zh-Hans");
    expect(ipcRenderer.invoke).toHaveBeenCalledExactlyOnceWith("audit:locale");
    const callback = rs.fn();
    const off = audit.onLocaleChange(callback);
    const [channel, listener] = rs.mocked(ipcRenderer.on).mock.calls[0];
    expect(channel).toBe("audit:localeChanged");
    listener({} as Electron.IpcRendererEvent, "ja");
    expect(callback).toHaveBeenCalledExactlyOnceWith("ja");
    off();
    expect(ipcRenderer.removeListener).toHaveBeenCalledExactlyOnceWith(channel, listener);
  });
});

it("exposes permission requests and setup completion only to the allowlisted macOS main frame", async () => {
  const remote = await load("https:", "darwin");
  expect(remote.macPermissions).toBeUndefined();
  expect(remote.onboarding).toBeUndefined();
  expect((await load("file:", "linux")).macPermissions).toBeUndefined();
  for (const [url, mainFrame] of [
    [onboardingUrl.replace("onboarding.html", "settings.html"), true],
    ["file:///tmp/onboarding.html", true],
    [onboardingUrl, false],
  ] as const) {
    const disallowed = await load("file:", "darwin", url, mainFrame);
    expect(disallowed.macPermissions).toBeUndefined();
    expect(disallowed.onboarding).toBeUndefined();
    const on = disallowed.on as (channel: string, callback: () => void) => () => void;
    on("macPermissions:changed", rs.fn());
  }
  expect(ipcRenderer.on).not.toHaveBeenCalled();

  const local = await load("file:", "darwin");
  const permissions = local.macPermissions as {
    getAll(): Promise<unknown>;
    request(id: string): Promise<void>;
    openSystemSettings(id: string): Promise<void>;
  };
  await permissions.getAll();
  await permissions.request("microphone");
  await permissions.openSystemSettings("computerUse");
  const onboarding = local.onboarding as {
    completeMacSetup(action: MacSetupAction): Promise<void>;
  };
  await onboarding.completeMacSetup("skip");
  await onboarding.completeMacSetup("open");
  expect(ipcRenderer.invoke.mock.calls).toEqual([
    ["macPermissions:getAll"],
    ["macPermissions:request", "microphone"],
    ["macPermissions:openSystemSettings", "computerUse"],
    ["onboarding:completeMacSetup", "skip"],
    ["onboarding:completeMacSetup", "open"],
  ]);

  const callback = rs.fn();
  const on = local.on as (channel: string, callback: (payload: unknown) => void) => () => void;
  const off = on("macPermissions:changed", callback);
  const [channel, listener] = ipcRenderer.on.mock.calls.at(-1)!;
  expect(channel).toBe("macPermissions:changed");
  listener({}, { microphone: "on" });
  expect(callback).toHaveBeenCalledExactlyOnceWith({ microphone: "on" });
  off();
  expect(ipcRenderer.removeListener).toHaveBeenCalledWith(channel, listener);
});

it("exposes permission actions and change events to the active dashboard main frame", async () => {
  ipcRenderer.sendSync.mockReturnValueOnce(true);
  const dashboard = await load("https:", "darwin", "https://ray.romeos.cc/settings/this-mac");
  expect(ipcRenderer.sendSync).toHaveBeenCalledExactlyOnceWith("macPermissions:isDashboard");
  expect(dashboard.onboarding).toBeUndefined();
  const bridge = dashboard.macPermissions as {
    getAll(): Promise<unknown>;
    request(id: string): Promise<void>;
    openSystemSettings(id: string): Promise<void>;
    onChange(callback: (status: unknown) => void): () => void;
  };
  await bridge.getAll();
  setUserActivation(false);
  await expect(bridge.request("computerUse")).rejects.toThrow("user click");
  await expect(bridge.openSystemSettings("notifications")).rejects.toThrow("user click");
  expect(ipcRenderer.invoke.mock.calls).toEqual([["macPermissions:getAll"]]);

  setUserActivation(true);
  await bridge.request("computerUse");
  await bridge.openSystemSettings("notifications");
  expect(ipcRenderer.invoke.mock.calls).toEqual([
    ["macPermissions:getAll"],
    ["macPermissions:request", "computerUse"],
    ["macPermissions:openSystemSettings", "notifications"],
  ]);
  const callback = rs.fn();
  const off = bridge.onChange(callback);
  const [channel, listener] = ipcRenderer.on.mock.calls.at(-1)!;
  expect(channel).toBe("macPermissions:changed");
  listener({}, { computerUse: "waiting" });
  expect(callback).toHaveBeenCalledExactlyOnceWith({ computerUse: "waiting" });
  off();
  expect(ipcRenderer.removeListener).toHaveBeenCalledWith(channel, listener);
  expect(
    (await load("https:", "darwin", "https://ray.romeos.cc", false)).macPermissions,
  ).toBeUndefined();
  expect(ipcRenderer.sendSync).toHaveBeenCalledTimes(1);
});
