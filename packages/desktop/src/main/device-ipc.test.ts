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
import { desktopSettings, readDeviceEnabled, readKeepDisplayOn, registerIpcHandlers } from "./ipc";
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
    setKeepDisplayOn: rs.fn(),
  };
  registerIpcHandlers(
    {
      runtime: { ensureReady },
      activeTarget: () => ({ kind: "remote", instance: { id: "i", name: "n", origin: ORIGIN } }),
    } as never,
    {
      openAuditWindow: rs.fn(),
      cloudAccount: {} as never,
      signOut: rs.fn(),
      confirmSignOut: rs.fn(async () => true),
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
        message: expect.stringMatching(/let Rome use this (Mac|PC)/i),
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

  it("asks once while a prompt is open and not at all while the switch is on", async () => {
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
    { url: "file:///Rome.app/audit.html", enabled: true },
    { url: ORIGIN, enabled: false },
  ])("applies $enabled from $url without a dialog", async ({ url, enabled }) => {
    rs.mocked(dialog.showMessageBox).mockClear();
    const { device, handlers } = register();
    await handlers.get("device:setEnabled")!(from(url), enabled);
    expect(device.setEnabled).toHaveBeenCalledExactlyOnceWith(enabled);
    expect(dialog.showMessageBox).not.toHaveBeenCalled();
  });
});

describe("Keep display on", () => {
  it("applies the choice and answers with the status", async () => {
    const { device, handlers } = register();
    expect(handlers.get("device:setKeepDisplayOn")!(from(ORIGIN), true)).toEqual(status);
    expect(device.setKeepDisplayOn).toHaveBeenCalledExactlyOnceWith(true);
    expect(() => handlers.get("device:setKeepDisplayOn")!(from(ORIGIN), "on")).toThrow();
    expect(() =>
      handlers.get("device:setKeepDisplayOn")!(from("https://other.romeos.cc"), true),
    ).toThrow("not available");
    expect(device.setKeepDisplayOn).toHaveBeenCalledTimes(1);
  });

  it("is off until turned on", () => {
    store.delete("device.keepDisplayOn");
    expect(readKeepDisplayOn()).toBe(false);
    store.set("device.keepDisplayOn", "true");
    expect(readKeepDisplayOn()).toBe(true);
    store.delete("device.keepDisplayOn");
  });
});

describe("The open Rome's session", () => {
  function registerAccount(renew: () => Promise<void>, signedInAfter = true) {
    const signOut = rs.fn(async () => undefined);
    const confirmSignOut = rs.fn(async () => true);
    const cloudAccount = {
      renewSession: rs.fn(renew),
      isSignedIn: rs.fn(async () => signedInAfter),
    } as unknown as Parameters<typeof registerIpcHandlers>[1]["cloudAccount"];
    const { handlers } = register({ cloudAccount, signOut, confirmSignOut });
    return { handlers, cloudAccount, signOut, confirmSignOut };
  }

  it("renews the open Rome's session for its own page only", async () => {
    const { handlers, cloudAccount, signOut } = registerAccount(async () => undefined);
    await expect(handlers.get("account:renewSession")!(from(ORIGIN))).resolves.toBe(true);
    expect(cloudAccount.renewSession).toHaveBeenCalledExactlyOnceWith("i");
    expect(signOut).not.toHaveBeenCalled();
    expect(() => handlers.get("account:renewSession")!(from("https://other.romeos.cc"))).toThrow(
      "not available",
    );
    expect(() =>
      handlers.get("account:renewSession")!(from("file:///Rome.app/audit.html")),
    ).toThrow("not available");
  });

  it("signs out when Rome Cloud refused the app's own sign-in", async () => {
    const { handlers, signOut } = registerAccount(async () => {
      throw new Error("cloud_unauthorized");
    }, false);
    await expect(handlers.get("account:renewSession")!(from(ORIGIN))).resolves.toBe(false);
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("stays signed in when the Rome could not give a session", async () => {
    const { handlers, signOut } = registerAccount(async () => {
      throw new Error("network");
    });
    await expect(handlers.get("account:renewSession")!(from(ORIGIN))).resolves.toBe(false);
    expect(signOut).not.toHaveBeenCalled();
  });

  it("signs out as the app menu's Log Out does", async () => {
    const { handlers, confirmSignOut } = registerAccount(async () => undefined);
    await expect(handlers.get("account:signOut")!(from(ORIGIN))).resolves.toBe(true);
    expect(confirmSignOut).toHaveBeenCalledTimes(1);
  });
});

const macSetupKey = "onboarding.thisMac";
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
    ...register({ cloudAccount, signOut: async () => onboarding.signedOut() }),
  };
}

it.each([
  ONBOARDING_URL,
  "file:///Rome.app/audit.html",
])("moves the guide on after a sign-in from %s", async (url) => {
  const { handlers, ensureReady, device } = registerSignIn(async () => {});
  await expect(handlers.get("cloud:signIn")!(signInFrame(url))).resolves.toMatchObject({
    signedIn: true,
  });
  expect(device.start).toHaveBeenCalledTimes(1);
  expect(ensureReady).toHaveBeenCalledTimes(1);
});

it("does not move on when sign-in fails or is cancelled", async () => {
  let rejectSignIn!: (error: Error) => void;
  const { handlers, ensureReady, device } = registerSignIn(
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectSignIn = reject;
      }),
    () => rejectSignIn(new Error("Sign-in was cancelled")),
  );
  const welcome = signInFrame(ONBOARDING_URL);
  const signingIn = handlers.get("cloud:signIn")!(welcome);
  handlers.get("cloud:cancelSignIn")!(welcome);
  await expect(signingIn).rejects.toThrow("Sign-in was cancelled");
  expect(ensureReady).not.toHaveBeenCalled();
  expect(device.start).not.toHaveBeenCalled();
});

it("ignores a late approval after another window starts a sign-in", async () => {
  let approve!: () => void;
  const signIn = rs
    .fn(async () => {})
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          approve = resolve;
        }),
    );
  const { handlers, ensureReady } = registerSignIn(signIn);
  const signingIn = handlers.get("cloud:signIn")!(signInFrame(ONBOARDING_URL));
  await handlers.get("cloud:signIn")!(signInFrame("file:///Rome.app/audit.html"));
  approve();
  await signingIn;
  expect(ensureReady).toHaveBeenCalledTimes(1);
  store.clear();
});

it("shows This Mac again after a Rome Cloud sign-out from Settings", async () => {
  const { handlers, onboarding } = registerSignIn(async () => {});
  store.set(macSetupKey, "done");
  expect(onboarding.isDue()).toBe(false);
  await handlers.get("cloud:signOut")!(signInFrame("file:///Rome.app/audit.html"));
  expect(store.has(macSetupKey)).toBe(false);
  expect(onboarding.isDue()).toBe(true);
  store.clear();
});

describe("the app's own settings", () => {
  const { handlers } = register();

  // The settings window is gone: its choices live in the app's menus, which
  // no page can reach.
  it("are not open to any page", () => {
    for (const channel of [
      "settings:get",
      "settings:set",
      "settings:openWindow",
      "runtime:setTarget",
      "runtime:openLogs",
      "device:setNotificationsEnabled",
    ]) {
      expect(handlers.has(channel)).toBe(false);
    }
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
      openAuditWindow: rs.fn(),
      cloudAccount: {} as never,
      signOut: rs.fn(),
      confirmSignOut: rs.fn(async () => true),
      device: {
        status: () => status,
        start: rs.fn(async () => undefined),
        setEnabled: rs.fn(async () => undefined),
        setKeepDisplayOn: rs.fn(),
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
      from("file:///Rome.app/audit.html"),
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

describe("the Mac app's downloaded update", () => {
  const install = rs.fn(async () => undefined);
  (ipcMain.handle as unknown as { mockClear(): void }).mockClear();
  registerIpcHandlers(
    {
      runtime: { isReady: () => true, getDashboardUrl: () => ORIGIN },
      activeTarget: () => ({ kind: "remote", instance: { id: "i", name: "n", origin: ORIGIN } }),
    } as never,
    {
      openAuditWindow: rs.fn(),
      cloudAccount: {} as never,
      signOut: rs.fn(),
      confirmSignOut: rs.fn(async () => true),
      device: {
        status: () => status,
        start: rs.fn(async () => undefined),
        setEnabled: rs.fn(async () => undefined),
        setKeepDisplayOn: rs.fn(),
      },
      appUpdate: { version: () => "1.2.5", install },
    },
  );
  const handlers = new Map(
    (ipcMain.handle as unknown as { mock: { calls: [string, Handler][] } }).mock.calls,
  );

  it("is told to the open Rome's page, which can install it", async () => {
    expect(handlers.get("appUpdate:get")!(from(`${ORIGIN}/chat`))).toBe("1.2.5");
    await handlers.get("appUpdate:install")!(from(`${ORIGIN}/chat`));
    expect(install).toHaveBeenCalledTimes(1);
  });

  it("is no other page's", () => {
    install.mockClear();
    for (const channel of ["appUpdate:get", "appUpdate:install"]) {
      expect(() => handlers.get(channel)!(from("https://evil.example/"))).toThrow(
        `${channel} is not available to this page`,
      );
    }
    expect(install).not.toHaveBeenCalled();
  });
});
