import { EventEmitter } from "events";
import { describe, expect, it, rs } from "@rstest/core";

const menuEvents = rs.hoisted(() => [] as EventEmitter[]);
const menus = rs.hoisted(() => [] as Electron.MenuItemConstructorOptions[][]);
const setContextMenu = rs.hoisted(() => rs.fn());

rs.mock("electron", () => ({
  app: { on: rs.fn() },
  BrowserWindow: class {},
  Menu: {
    buildFromTemplate: (template: Electron.MenuItemConstructorOptions[]) => {
      menus.push(template);
      const events = new EventEmitter();
      menuEvents.push(events);
      return events;
    },
  },
  Tray: class {
    setToolTip() {}
    setContextMenu = setContextMenu;
    on() {}
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true }),
    createFromBuffer: () => ({ setTemplateImage() {} }),
  },
}));
rs.mock("./lifecycle", () => ({ isQuitting: () => false, requestStopAndQuit: rs.fn() }));
rs.mock("node:fs", () => ({ existsSync: () => true }));
import * as hostApi from "@rome-os/node-core/host" with { rstest: "importActual" };

rs.mock("@rome-os/node-core/host", () => ({
  ...hostApi,
  launchPermissionSetup: rs.fn(),
  probeHelperPermissions: rs.fn(),
}));
rs.mock("./logger", () => ({
  createLogger: () => ({ error: rs.fn(), info: rs.fn(), warn: rs.fn() }),
}));

import type { RuntimeStatus } from "./runtime/provider";
import type { Runtime } from "./runtime/runtime";
import type { DeviceStatus } from "./cloud/device-host";
import type { DesktopLocale } from "./locale";
import { createComputerUseSettings } from "./computer-use-settings";
import { quickStartItems, setupTray, shareShortcutItems, statusLabel, thisMacLabel } from "./tray";

it("refreshes an expired grant on a runtime status rebuild", async () => {
  const runtime = Object.assign(new EventEmitter(), {
    getStatus: () => status({ phase: "ready" }),
  });
  let now = 0;
  let resolveProbe!: (granted: boolean) => void;
  const pendingProbe = new Promise<boolean>((resolve) => {
    resolveProbe = resolve;
  });
  const probePermissions = rs
    .fn(async () => true)
    .mockResolvedValueOnce(true)
    .mockReturnValueOnce(pendingProbe);
  const computerUseSettings = createComputerUseSettings(
    "/Rome.app/Contents/MacOS/rome-computer-use",
    () => true,
    {
      available: () => true,
      settings: { read: () => "true", write: () => {} },
      probePermissions,
      permissionCacheTtlMs: 60_000,
      now: () => now,
    },
  );
  await computerUseSettings.refreshPermissions();
  setupTray({
    getMainWindow: () => null,
    ensureMainWindow: rs.fn(),
    openSettings: rs.fn(),
    runtime: runtime as unknown as Runtime,
    floatingPill: null,
    computerUseSettings,
  });
  const labels = () => menus.at(-1)?.map(({ label }) => label);
  expect(labels()).toContain("This Mac: On");

  now = 60_001;
  runtime.emit("status", runtime.getStatus());
  await Promise.resolve();
  expect(probePermissions).toHaveBeenCalledTimes(2);
  expect(labels()).toContain("This Mac: On");
  expect(labels()).not.toContain("This Mac: Needs Permission");

  const refresh = computerUseSettings.refreshPermissions();
  resolveProbe(true);
  await refresh;
  expect(probePermissions).toHaveBeenCalledTimes(2);
  expect(labels()).toContain("This Mac: On");

  computerUseSettings.invalidatePermissions();
  expect(labels()).toContain("This Mac: Needs Permission");
  expect(labels()).not.toContain("This Mac: On");
});

it("applies expired permission updates only after the open menu closes", async () => {
  let runtimeStatus = status({ phase: "ready" });
  const runtime = Object.assign(new EventEmitter(), { getStatus: () => runtimeStatus });
  let now = 0;
  let resolveProbe!: (granted: boolean) => void;
  const pendingProbe = new Promise<boolean>((resolve) => {
    resolveProbe = resolve;
  });
  const probePermissions = rs
    .fn(async () => true)
    .mockResolvedValueOnce(true)
    .mockReturnValueOnce(pendingProbe);
  const computerUseSettings = createComputerUseSettings(
    "/Rome.app/Contents/MacOS/rome-computer-use",
    () => true,
    {
      available: () => true,
      settings: { read: () => "true", write: () => {} },
      probePermissions,
      permissionCacheTtlMs: 60_000,
      now: () => now,
    },
  );
  await computerUseSettings.refreshPermissions();
  setupTray({
    getMainWindow: () => null,
    ensureMainWindow: rs.fn(),
    openSettings: rs.fn(),
    runtime: runtime as unknown as Runtime,
    floatingPill: null,
    computerUseSettings,
  });
  const openMenu = menuEvents.at(-1)!;
  expect(menus.at(-1)?.map(({ label }) => label)).toContain("This Mac: On");
  setContextMenu.mockClear();

  now = 60_001;
  openMenu.emit("menu-will-show");
  expect(computerUseSettings.status().state).toBe("on");
  expect(setContextMenu).not.toHaveBeenCalled();

  const refresh = computerUseSettings.refreshPermissions();
  resolveProbe(false);
  await refresh;
  expect(probePermissions).toHaveBeenCalledTimes(2);
  expect(computerUseSettings.status().state).toBe("needs_permission");
  runtimeStatus = status({ phase: "failed" });
  runtime.emit("status", runtimeStatus);
  expect(setContextMenu).not.toHaveBeenCalled();

  openMenu.emit("menu-will-close");
  expect(setContextMenu).toHaveBeenCalledExactlyOnceWith(menuEvents.at(-1));
  expect(menus.at(-1)?.map(({ label }) => label)).toEqual(
    expect.arrayContaining(["This Mac: Needs Permission", "Status: Failed"]),
  );
});

function status(partial: Partial<RuntimeStatus>): RuntimeStatus {
  return {
    phase: "starting_rome",
    title: "",
    detail: "",
    primaryAction: "none",
    dashboardUrl: "https://ray.romeos.cc",
    lastError: null,
    ...partial,
  };
}

describe("statusLabel", () => {
  it("names the Rome Cloud states", () => {
    expect(statusLabel(null)).toBe("Status: Starting…");
    expect(statusLabel(status({ phase: "ready" }))).toBe("Status: Ready");
    expect(statusLabel(status({ phase: "waiting_for_user", primaryAction: "sign_in" }))).toBe(
      "Status: Not signed in",
    );
    expect(
      statusLabel(status({ phase: "waiting_for_user", primaryAction: "choose_instance" })),
    ).toBe("Status: Waiting for you");
    expect(statusLabel(status({ phase: "failed", lastError: "offline" }))).toBe(
      "Status: Failed — offline",
    );
  });

  // The private VM's install, image and boot phases are gone; whatever is in
  // flight is a hosted Rome being reached.
  it("reads every in-flight phase as connecting", () => {
    expect(statusLabel(status({ phase: "starting_rome" }))).toBe("Status: Connecting…");
    expect(statusLabel(status({ phase: "waiting_for_health" }))).toBe("Status: Connecting…");
  });
});

describe("setupTray", () => {
  // A hosted Rome keeps running after the app quits, so there is no agent to
  // stop on the way out.
  it("offers Quit Rome, never Stop agent and quit", () => {
    const runtime = Object.assign(new EventEmitter(), {
      getStatus: () => status({ phase: "ready" }),
    }) as unknown as Runtime;
    setupTray({
      getMainWindow: () => null,
      ensureMainWindow: rs.fn(),
      openSettings: rs.fn(),
      runtime,
      floatingPill: null,
      openAuditLog: rs.fn(),
    });
    const labels = menus.at(-1)?.map((item) => item.label);
    expect(labels).toContain("Quit Rome");
    expect(labels).toContain("Status: Ready");
    expect(labels).toContain("Computer Use Log…");
    expect(labels?.some((label) => label?.startsWith("This Mac:"))).toBe(false);
    expect(labels?.some((label) => /agent|Stopping/.test(label ?? ""))).toBe(false);
  });

  it("keeps one This Mac line, with the permission items in its submenu", () => {
    const runtime = Object.assign(new EventEmitter(), {
      getStatus: () => status({ phase: "ready" }),
    }) as unknown as Runtime;
    const open = rs.fn(async () => undefined);
    const setup = rs.fn(async () => undefined);
    const openAuditLog = rs.fn();
    const refreshPermissions = rs.fn(async () => {});
    let permissionChange = () => {};
    let enabled = false;
    let permissionsGranted = false;
    let helperPresent = true;
    let currentDevice: DeviceStatus = { state: "off" };
    let notifyChange: () => void = () => {};
    setupTray({
      getMainWindow: () => null,
      ensureMainWindow: rs.fn(),
      openSettings: rs.fn(),
      runtime,
      floatingPill: null,
      device: {
        status: () => currentDevice,
        onChange: (listener) => {
          notifyChange = listener;
        },
      },
      openAuditLog,
      computerUseSettings: {
        optedIn: true,
        setOptedIn: rs.fn(),
        refreshForLifecycle: rs.fn(),
        status: () => ({
          enabled,
          helperPresent,
          optedIn: true,
          permissionResult: permissionsGranted,
          permissionsGranted,
          state: !enabled
            ? "off"
            : !helperPresent
              ? "unavailable"
              : permissionsGranted
                ? "on"
                : "needs_permission",
        }),
        onChange: (listener) => {
          permissionChange = listener;
          return () => {};
        },
        refreshPermissions,
        invalidatePermissions: rs.fn(),
        setup,
        open,
      },
    });
    const thisMacItems = () => menus.at(-1)?.filter(({ label }) => label?.startsWith("This Mac:"));
    const item = menus.at(-1)?.find(({ label }) => label === "This Mac: Off");
    const submenu = item?.submenu as Electron.MenuItemConstructorOptions[];
    expect(thisMacItems()).toHaveLength(1);
    expect(submenu[0]?.label).toBe("Set Up Permissions…");
    submenu[0]?.click?.({} as never, undefined, {} as never);
    expect(setup).toHaveBeenCalledTimes(1);
    submenu
      .find(({ label }) => label === "Screen Recording Settings…")
      ?.click?.({} as never, undefined, {} as never);
    expect(open).toHaveBeenCalledWith("screenRecording");
    expect(menus.at(-1)?.map(({ label }) => label)).not.toContain("Computer Use Log…");
    expect(submenu.slice(-3)).toEqual([
      expect.objectContaining({ label: "Screen Recording Settings…" }),
      { type: "separator" },
      { label: "Computer Use Log…", click: openAuditLog },
    ]);
    menuEvents.at(-1)?.emit("menu-will-show");
    expect(refreshPermissions).toHaveBeenCalledTimes(1);
    menuEvents.at(-1)?.emit("menu-will-close");

    enabled = true;
    helperPresent = false;
    notifyChange();
    // Without the helper, Rome still runs programs here; only app windows are missing.
    const missing = menus.at(-1)?.find(({ label }) => label === "This Mac: On");
    expect(refreshPermissions).toHaveBeenCalledTimes(2);
    expect(missing?.submenu).toEqual([
      expect.objectContaining({ label: "Accessibility Settings…" }),
      expect.objectContaining({ label: "Screen Recording Settings…" }),
      { type: "separator" },
      { label: "Computer Use Log…", click: openAuditLog },
    ]);

    helperPresent = true;
    permissionChange();
    expect(menus.at(-1)?.map(({ label }) => label)).toContain("This Mac: Needs Permission");
    permissionsGranted = true;
    permissionChange();
    expect(menus.at(-1)?.map(({ label }) => label)).toContain("This Mac: On");

    enabled = false;
    currentDevice = {
      state: "disabled",
      deviceId: "d1",
      name: "Mac",
      connection: "connected",
      computerUse: false,
    };
    notifyChange();
    expect(thisMacItems()?.map(({ label }) => label)).toEqual(["This Mac: Off"]);
  });
});

describe("thisMacLabel", () => {
  const device = (partial: Partial<Extract<DeviceStatus, { deviceId: string }>>): DeviceStatus => ({
    state: "connected",
    deviceId: "d1",
    name: "Mac",
    connection: "connected",
    computerUse: true,
    ...partial,
  });

  it("says nothing while signed out without window control", () => {
    expect(thisMacLabel({ state: "off" })).toBeNull();
    expect(thisMacLabel(null)).toBeNull();
  });

  it("says whether Rome may use this Mac, then its connection, then its grants", () => {
    expect(thisMacLabel(device({}))).toBe("This Mac: On");
    expect(thisMacLabel(device({ computerUse: false, state: "disabled" }))).toBe("This Mac: Off");
    expect(thisMacLabel(device({ connection: "connecting", state: "connecting" }))).toBe(
      "This Mac: Connecting…",
    );
    expect(
      thisMacLabel(device({ connection: "offline", computerUse: false, state: "disabled" })),
    ).toBe("This Mac: Off");
    expect(thisMacLabel(device({ connection: "offline", state: "offline" }))).toBe(
      "This Mac: Offline",
    );
    expect(thisMacLabel(device({}), "needs_permission")).toBe("This Mac: Needs Permission");
    expect(thisMacLabel(device({}), "not_set_up", "zh-Hans")).toBe("这台 Mac：需要授权");
    expect(thisMacLabel({ state: "off" }, "off")).toBe("This Mac: Off");
  });
});

describe("shareShortcutItems", () => {
  const target = {
    appId: "what-does-it-mean",
    name: "Clear Translate",
    url: "https://ray.romeos.cc/full/apps/what-does-it-mean",
    param: "text",
  };

  it("lists nothing until an app is chosen", () => {
    expect(shareShortcutItems(null)).toEqual([]);
    expect(shareShortcutItems({ current: () => null, open: rs.fn(), clear: rs.fn() })).toEqual([]);
  });

  it("names the chosen app and offers to open it or turn the key off", () => {
    const shortcut = { current: () => target, open: rs.fn(), clear: rs.fn() };
    const [item] = shareShortcutItems(shortcut);
    expect(item.label).toBe("⌥D Opens Clear Translate");
    const [open, turnOff] = item.submenu as Electron.MenuItemConstructorOptions[];
    open.click?.({} as never, undefined, {} as never);
    turnOff.click?.({} as never, undefined, {} as never);
    expect(shortcut.open).toHaveBeenCalledOnce();
    expect(shortcut.clear).toHaveBeenCalledOnce();
  });
});

describe("quickStartItems", () => {
  const box = (shortcut: {
    accelerator: string | null;
    label: string | null;
    registered: boolean;
  }) => ({
    shortcut: () => ({ recording: false, problem: null, ...shortcut }),
    setShortcut: rs.fn(),
    toggle: rs.fn(),
  });

  it("lists nothing without a quick start", () => {
    expect(quickStartItems(null)).toEqual([]);
  });

  it("opens the box, showing the key it holds without registering it again", () => {
    const quickStart = box({ accelerator: "Alt+Space", label: "⌥Space", registered: true });
    const [item] = quickStartItems(quickStart, "zh-Hans");
    expect(item.label).toBe("快速开始");
    const [open, off] = item.submenu as Electron.MenuItemConstructorOptions[];
    expect(open).toMatchObject({
      label: "打开快速开始",
      accelerator: "Alt+Space",
      registerAccelerator: false,
    });
    open.click?.({} as never, undefined, {} as never);
    expect(quickStart.toggle).toHaveBeenCalledOnce();
    expect(off.label).toBe("关闭 ⌥Space");
    off.click?.({} as never, undefined, {} as never);
    expect(quickStart.setShortcut).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("turns the default key back on once it is off, and shows no key another app holds", () => {
    const off = box({ accelerator: null, label: null, registered: false });
    const [, on] = quickStartItems(off)[0].submenu as Electron.MenuItemConstructorOptions[];
    expect(on.label).toBe("Turn On ⌥Space");
    on.click?.({} as never, undefined, {} as never);
    expect(off.setShortcut).toHaveBeenCalledExactlyOnceWith("Alt+Space");

    const taken = box({ accelerator: "Alt+Space", label: "⌥Space", registered: false });
    const [open] = quickStartItems(taken)[0].submenu as Electron.MenuItemConstructorOptions[];
    expect(open).not.toHaveProperty("accelerator");
  });
});

it("rebuilds the menu in each resolved locale as the locale changes", () => {
  const runtime = Object.assign(new EventEmitter(), {
    getStatus: () => status({ phase: "ready" }),
  }) as unknown as Runtime;
  let locale: DesktopLocale = "en";
  let optedIn = true;
  let notify = () => {};
  setupTray({
    getMainWindow: () => null,
    ensureMainWindow: rs.fn(),
    openSettings: rs.fn(),
    openAuditLog: rs.fn(),
    runtime,
    floatingPill: null,
    locale: {
      resolve: () => locale,
      onChange: (listener) => {
        notify = () => listener(locale);
        return () => {};
      },
    },
    computerUseSettings: {
      get optedIn() {
        return optedIn;
      },
      setOptedIn: rs.fn(),
      refreshForLifecycle: rs.fn(),
      status: () => ({
        enabled: true,
        helperPresent: true,
        optedIn,
        permissionResult: undefined,
        permissionsGranted: false,
        state: optedIn ? "needs_permission" : "not_set_up",
      }),
      setup: rs.fn(),
      open: rs.fn(),
      onChange: () => () => {},
      refreshPermissions: rs.fn(),
      invalidatePermissions: rs.fn(),
    },
  });

  const labels = [
    [
      "en",
      "Show Rome",
      "Status: Ready",
      "This Mac: Needs Permission",
      "This Mac: Needs Permission",
      "Computer Use Log…",
    ],
    [
      "zh-Hans",
      "显示 Rome",
      "状态：就绪",
      "这台 Mac：需要授权",
      "这台 Mac：需要授权",
      "Computer Use 日志…",
    ],
    [
      "zh-Hant",
      "顯示 Rome",
      "狀態：就緒",
      "這台 Mac：需要授權",
      "這台 Mac：需要授權",
      "Computer Use 記錄…",
    ],
    [
      "ja",
      "Rome を表示",
      "状態：準備完了",
      "この Mac：権限が必要",
      "この Mac：権限が必要",
      "Computer Use ログ…",
    ],
  ] as const;
  for (const [tag, show, ready, permission, notSetUp, audit] of labels) {
    locale = tag;
    optedIn = true;
    notify();
    const template = menus.at(-1)!;
    expect(template.map(({ label }) => label)).toEqual(
      expect.arrayContaining([show, ready, permission]),
    );
    expect(template.find(({ label }) => label === permission)?.submenu).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: audit })]),
    );
    optedIn = false;
    notify();
    const initial = menus.at(-1)!.find(({ label }) => label === notSetUp);
    expect(initial?.submenu).toEqual(
      expect.arrayContaining([expect.objectContaining({ label: audit })]),
    );
  }
});

it("carries the Rome menu below Settings and reads it again each time the menu opens", () => {
  const runtime = Object.assign(new EventEmitter(), {
    getStatus: () => status({ phase: "ready" }),
  });
  let romeListener: (() => void) | undefined;
  let romeItems: Electron.MenuItemConstructorOptions[] = [{ label: "Ray's Rome" }];
  const romeMenu = {
    items: rs.fn(() => romeItems),
    refresh: rs.fn(async () => {}),
    onChange: rs.fn((listener: () => void) => {
      romeListener = listener;
      return () => {};
    }),
  };
  const openSettings = rs.fn();
  setupTray({
    getMainWindow: () => null,
    ensureMainWindow: rs.fn(),
    openSettings,
    romeMenu,
    runtime: runtime as unknown as Runtime,
    floatingPill: null,
  });
  const template = () => menus.at(-1)!;
  const labels = template().map(({ label }) => label);
  expect(labels.indexOf("Rome")).toBe(labels.indexOf("Settings…") + 1);
  expect(template().find(({ label }) => label === "Rome")?.submenu).toEqual([
    { label: "Ray's Rome" },
  ]);
  (template().find(({ label }) => label === "Settings…")?.click as () => void)();
  expect(openSettings).toHaveBeenCalled();

  menuEvents.at(-1)!.emit("menu-will-show");
  expect(romeMenu.refresh).toHaveBeenCalledTimes(1);
  // What the read brings shows the next time: the open menu stays as it is.
  const count = menus.length;
  romeItems = [{ label: "Team Rome" }];
  romeListener?.();
  expect(menus.length).toBe(count);
  menuEvents.at(-1)!.emit("menu-will-close");
  expect(template().find(({ label }) => label === "Rome")?.submenu).toEqual([
    { label: "Team Rome" },
  ]);
});
