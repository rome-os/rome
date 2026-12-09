import { describe, expect, it, rs } from "@rstest/core";

const warn = rs.hoisted(() => rs.fn());
rs.mock("./logger", () => ({ createLogger: () => ({ warn }) }));

const store = rs.hoisted(() => new Map<string, string>());

rs.mock("electron", () => ({
  ipcMain: { handle: rs.fn() },
  BrowserWindow: { fromWebContents: rs.fn() },
  dialog: { showMessageBox: rs.fn() },
  app: { getVersion: () => "0.0.0", isPackaged: false },
  shell: {},
}));
rs.mock("drizzle-orm", () => ({ eq: (_column: unknown, value: unknown) => value }));
rs.mock("./db/schema", () => ({ settings: { key: "key" } }));
rs.mock("./db/database", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: (key: string) => ({
          get: () => (store.has(key) ? { value: store.get(key) } : undefined),
        }),
      }),
    }),
    insert: () => ({
      values: ({ key, value }: { key: string; value: string }) => ({
        onConflictDoUpdate: () => ({
          run: () => {
            store.set(key, value);
          },
        }),
      }),
    }),
    delete: () => ({
      where: (key: string) => ({ run: () => store.delete(key) }),
    }),
  }),
}));
rs.mock("./pick-folder", () => ({ pickFolder: rs.fn() }));

import { BrowserWindow, dialog, ipcMain } from "electron";
import type { DeviceStatus } from "./cloud/device-host";
import {
  desktopSettings,
  readDeviceEnabled,
  readNotificationsEnabled,
  registerIpcHandlers,
} from "./ipc";
import { ONBOARDING_URL } from "./ipc-trust";
import { createMacOnboarding } from "./mac-onboarding";

it("keeps remote execution off and logs an invalid device.enabled setting", () => {
  store.set("device.enabled", "invalid");
  try {
    expect(readDeviceEnabled()).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("device.enabled"));
  } finally {
    store.delete("device.enabled");
  }
});

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const ORIGIN = "https://ray.romeos.cc";
const status: DeviceStatus = {
  state: "disabled",
  deviceId: "d1",
  name: "Mac",
  connection: "connected",
  computerUse: false,
};

function register(options: Partial<Parameters<typeof registerIpcHandlers>[1]> = {}) {
  const ensureReady = rs.fn(async () => {});
  const device = {
    status: () => status,
    start: rs.fn(async () => undefined),
    setEnabled: rs.fn(async () => undefined),
  };
  registerIpcHandlers(
    {
      runtime: { ensureReady },
      activeTarget: () => ({ kind: "remote", instance: { id: "i", name: "n", origin: ORIGIN } }),
    } as never,
    {
      openSettingsWindow: rs.fn(),
      openAuditWindow: rs.fn(),
      cloudAccount: {} as never,
      signOut: rs.fn(),
      device,
      ...options,
    },
  );
  const handlers = new Map<string, Handler>();
  for (const [channel, handler] of (
    ipcMain.handle as unknown as { mock: { calls: [string, Handler][] } }
  ).mock.calls)
    handlers.set(channel, handler);
  return { device, handlers, ensureReady };
}

const from = (url: string, parent: unknown = null) => ({ senderFrame: { url, parent } });

describe("Computer use confirmation", () => {
  it.each([
    { response: 0, confirm: false },
    { response: 1, confirm: true },
  ])("requires an explicit local confirmation for an instance request (confirm=$confirm)", async ({
    response,
    confirm,
  }) => {
    store.set("device.enabled", "false");
    const { device, handlers } = register();
    const sender = {};
    const window = {} as BrowserWindow;
    rs.mocked(BrowserWindow.fromWebContents).mockReturnValueOnce(window);
    rs.mocked(dialog.showMessageBox).mockResolvedValueOnce({ response, checkboxChecked: false });
    const result = await handlers.get("device:setEnabled")!({ ...from(ORIGIN), sender }, true);
    expect(BrowserWindow.fromWebContents).toHaveBeenCalledWith(sender);
    expect(dialog.showMessageBox).toHaveBeenCalledWith(
      window,
      expect.objectContaining({
        message: expect.stringMatching(/turn on Computer use/i),
        buttons: ["Cancel", "Turn On"],
        defaultId: 0,
        cancelId: 0,
      }),
    );
    if (confirm) expect(device.setEnabled).toHaveBeenCalledExactlyOnceWith(true);
    else {
      expect(device.setEnabled).not.toHaveBeenCalled();
      expect(result).toEqual(status);
    }
  });

  it("asks once while a prompt is open and not at all while Computer use is on", async () => {
    rs.mocked(dialog.showMessageBox).mockClear();
    store.set("device.enabled", "false");
    const { device, handlers } = register();
    let answer!: (value: { response: number; checkboxChecked: boolean }) => void;
    rs.mocked(dialog.showMessageBox).mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const first = handlers.get("device:setEnabled")!(from(ORIGIN), true);
    await expect(handlers.get("device:setEnabled")!(from(ORIGIN), true)).resolves.toEqual(status);
    answer({ response: 0, checkboxChecked: false });
    await first;
    expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
    expect(device.setEnabled).not.toHaveBeenCalled();

    store.set("device.enabled", "true");
    rs.mocked(dialog.showMessageBox).mockClear();
    await expect(handlers.get("device:setEnabled")!(from(ORIGIN), true)).resolves.toEqual(status);
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
    store.delete("device.enabled");
  });

  it.each([
    { url: "file:///Rome.app/settings.html", enabled: true },
    { url: ORIGIN, enabled: false },
  ])("applies $enabled from $url without a dialog", async ({ url, enabled }) => {
    rs.mocked(dialog.showMessageBox).mockClear();
    const { device, handlers } = register();
    await handlers.get("device:setEnabled")!(from(url), enabled);
    expect(device.setEnabled).toHaveBeenCalledExactlyOnceWith(enabled);
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });
});

const macSetupKey = "onboarding.macSetup";
const signInFrame = (url: string) => {
  const senderFrame = { url };
  return { sender: { mainFrame: senderFrame }, senderFrame };
};

function registerSignIn(signIn: () => Promise<void>, cancelSignIn = () => {}) {
  store.clear();
  const onboarding = createMacOnboarding("darwin", desktopSettings);
  const cloudAccount = {
    signIn,
    cancelSignIn,
    isSignedIn: async () => true,
    cloudOrigin: "https://romeos.cc",
  } as Parameters<typeof registerIpcHandlers>[1]["cloudAccount"];
  return {
    onboarding,
    ...register({
      cloudAccount,
      welcomeSignedIn: onboarding.signedInFromWelcome,
      signOut: async () => onboarding.signedOut(),
    }),
  };
}

it("persists setup before starting the runtime after browser approval and a welcome frame reload", async () => {
  let approve!: () => void;
  const { handlers, ensureReady } = registerSignIn(
    () =>
      new Promise<void>((resolve) => {
        approve = resolve;
      }),
  );
  const event = signInFrame(ONBOARDING_URL);
  const signingIn = handlers.get("cloud:signIn")!(event);
  expect(store.has(macSetupKey)).toBe(false);
  expect(ensureReady).not.toHaveBeenCalled();
  event.sender.mainFrame = { ...event.senderFrame };
  let pendingAtStart: string | undefined;
  ensureReady.mockImplementationOnce(async () => {
    pendingAtStart = store.get(macSetupKey);
  });
  approve();
  await signingIn;
  expect(ensureReady).toHaveBeenCalledTimes(1);
  expect(pendingAtStart).toBe("pending");
  expect(createMacOnboarding("darwin", desktopSettings).isDue()).toBe(true);
  store.clear();
});

it("does not schedule Mac setup when welcome sign-in is cancelled and Settings signs in", async () => {
  let rejectSignIn!: (error: Error) => void;
  const signIn = rs
    .fn(async () => {})
    .mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSignIn = reject;
        }),
    );
  const { handlers, ensureReady, onboarding } = registerSignIn(signIn, () => {
    rejectSignIn(new Error("Sign-in was cancelled"));
  });
  const welcome = signInFrame(ONBOARDING_URL);
  const settings = signInFrame("file:///Rome.app/settings.html");
  const signingIn = handlers.get("cloud:signIn")!(welcome);
  handlers.get("cloud:cancelSignIn")!(welcome);
  await expect(signingIn).rejects.toThrow("Sign-in was cancelled");
  await expect(handlers.get("cloud:signIn")!(settings)).resolves.toMatchObject({ signedIn: true });
  expect(onboarding.isDue()).toBe(false);
  expect(store.has(macSetupKey)).toBe(false);
  expect(ensureReady).not.toHaveBeenCalled();
});

it("clears pending Mac setup when the user signs out and signs in again from Settings", async () => {
  const { handlers, onboarding } = registerSignIn(async () => {});
  const settings = signInFrame("file:///Rome.app/settings.html");
  await handlers.get("cloud:signIn")!(signInFrame(ONBOARDING_URL));
  expect(onboarding.isDue()).toBe(true);

  await handlers.get("cloud:signOut")!(settings);
  await handlers.get("cloud:signIn")!(settings);
  expect(onboarding.isDue()).toBe(false);
  expect(store.has(macSetupKey)).toBe(false);
});

it("leaves setup clear when welcome sign-in fails", async () => {
  const { handlers, ensureReady, onboarding } = registerSignIn(async () => {
    throw new Error("Sign-in failed");
  });
  await expect(handlers.get("cloud:signIn")!(signInFrame(ONBOARDING_URL))).rejects.toThrow(
    "Sign-in failed",
  );
  expect(onboarding.isDue()).toBe(false);
  expect(store.has(macSetupKey)).toBe(false);
  expect(ensureReady).not.toHaveBeenCalled();
});

it("ignores late welcome sign-in approval after Settings starts another sign-in", async () => {
  let approve!: () => void;
  const signIn = rs
    .fn(async () => {})
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          approve = resolve;
        }),
    );
  const { handlers, ensureReady, onboarding } = registerSignIn(signIn);
  const signingIn = handlers.get("cloud:signIn")!(signInFrame(ONBOARDING_URL));
  await handlers.get("cloud:signIn")!(signInFrame("file:///Rome.app/settings.html"));
  approve();
  await signingIn;
  expect(onboarding.isDue()).toBe(false);
  expect(store.has(macSetupKey)).toBe(false);
  expect(ensureReady).not.toHaveBeenCalled();
  store.clear();
});

describe("notifications setting", () => {
  it("is on until the user turns it off", () => {
    store.clear();
    expect(readNotificationsEnabled()).toBe(true);
    store.set("notifications.enabled", "false");
    expect(readNotificationsEnabled()).toBe(false);
    store.set("notifications.enabled", "true");
    expect(readNotificationsEnabled()).toBe(true);
  });

  it("is a separate setting from Computer use", () => {
    store.clear();
    store.set("notifications.enabled", "false");
    expect(readDeviceEnabled()).toBe(true);
  });
});

describe("who can change the notifications setting", () => {
  const { device, handlers } = register();
  const set = handlers.get("settings:set")!;
  const get = handlers.get("settings:get")!;

  it.each([
    "file:///Rome.app/settings.html",
    ONBOARDING_URL,
  ])("lets %s turn notifications off through settings:set", async (url) => {
    store.clear();
    const own = from(url);
    await set(own, "notifications.enabled", "false");
    expect(store.get("notifications.enabled")).toBe("false");
    expect(readNotificationsEnabled()).toBe(false);
    expect(await get(own, "notifications.enabled")).toBe("false");
  });

  it("is never the Rome's dashboard, or any other page", () => {
    store.clear();
    for (const event of [
      from(`${ORIGIN}/settings`),
      from(`${ORIGIN}/app`, {}),
      from("https://evil.example/"),
      { senderFrame: null },
    ]) {
      expect(() => set(event, "notifications.enabled", "false")).toThrow(
        "settings:set is not available to this page",
      );
      expect(() => get(event, "notifications.enabled")).toThrow(
        "settings:get is not available to this page",
      );
    }
    expect(store.has("notifications.enabled")).toBe(false);
  });

  it("has no device channel for it, so the dashboard's device bridge cannot reach it", () => {
    expect(handlers.has("device:setNotificationsEnabled")).toBe(false);
    expect(device.setEnabled).not.toHaveBeenCalled();
  });
});

describe("who can put an app on the Desktop", () => {
  const addToDesktop = rs.fn(async () => ({ path: "/Users/me/Desktop/Recipes.app" }));
  (ipcMain.handle as unknown as { mockClear(): void }).mockClear();
  registerIpcHandlers(
    {
      runtime: { isReady: () => true, getDashboardUrl: () => ORIGIN },
      activeTarget: () => ({ kind: "remote", instance: { id: "i", name: "n", origin: ORIGIN } }),
    } as never,
    {
      openSettingsWindow: rs.fn(),
      openAuditWindow: rs.fn(),
      cloudAccount: {} as never,
      signOut: rs.fn(),
      device: {
        status: () => status,
        start: rs.fn(async () => undefined),
        setEnabled: rs.fn(async () => undefined),
      },
      apps: { addToDesktop },
    },
  );
  const handler = (
    ipcMain.handle as unknown as { mock: { calls: [string, Handler][] } }
  ).mock.calls.find(([channel]) => channel === "apps:addToDesktop")![1];

  it("is the open Rome's dashboard, for an app of that Rome", async () => {
    await handler(from(`${ORIGIN}/apps`), "recipes");
    expect(addToDesktop).toHaveBeenCalledWith(ORIGIN, "recipes");
  });

  it("is no other page, and takes only an app id", () => {
    addToDesktop.mockClear();
    for (const event of [
      from(`${ORIGIN}/apps`, {}),
      from("https://evil.example/"),
      from("file:///Rome.app/settings.html"),
      { senderFrame: null },
    ]) {
      expect(() => handler(event, "recipes")).toThrow(
        "apps:addToDesktop is not available to this page",
      );
    }
    expect(() => handler(from(`${ORIGIN}/apps`), "../x")).toThrow();
    expect(addToDesktop).not.toHaveBeenCalled();
  });
});
