import { beforeEach, expect, it, rs } from "@rstest/core";
import { ipcMain, Notification, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { ONBOARDING_URL } from "./ipc-trust";
import { createMacOnboarding, onboardingStep, registerMacSetupCompletion } from "./mac-onboarding";
import type { RuntimeStatus } from "./runtime/provider";

rs.mock("electron", () => ({
  ipcMain: { handle: rs.fn() },
  Notification: { isSupported: rs.fn() },
}));
rs.mock("./logger", () => ({ createLogger: () => ({ warn: rs.fn() }) }));

beforeEach(() => {
  rs.mocked(Notification.isSupported).mockReset();
});

const url = "https://ray.romeos.cc";
const macSetupKey = "onboarding.macSetup";
const ready: RuntimeStatus = {
  phase: "ready",
  title: "",
  detail: "",
  primaryAction: "none",
  dashboardUrl: url,
  lastError: null,
};

function setup(platform: NodeJS.Platform = "darwin", state?: "pending" | "done") {
  const stored = new Map<string, string>();
  if (state) stored.set(macSetupKey, state);
  const settings = {
    read: rs.fn((key: string) => stored.get(key) ?? null),
    write: rs.fn((key: string, value: string) => {
      stored.set(key, value);
    }),
    remove: (key: string) => {
      stored.delete(key);
    },
  };
  return { settings, onboarding: createMacOnboarding(platform, settings) };
}

it("projects the runtime and Mac setup gate to the welcome, setup or dashboard step", () => {
  expect(onboardingStep("waiting_for_user", true)).toBe("welcome");
  expect(onboardingStep("waiting_for_health", true)).toBe("welcome");
  expect(onboardingStep("ready", true)).toBe("macSetup");
  expect(onboardingStep("ready", false)).toBe("dashboard");
});

it("shows Mac setup only when an onboarding sign-in reaches ready", () => {
  const { onboarding } = setup();
  expect(onboarding.status(ready)).toBe(ready);
  onboarding.signedInFromWelcome();
  expect(
    onboarding.status({ ...ready, phase: "waiting_for_user", primaryAction: "choose_instance" }),
  ).not.toHaveProperty("macSetup");
  expect(onboarding.status(ready)).toHaveProperty("macSetup", true);
  expect(onboarding.isDue()).toBe(true);
  const signedOut = { ...ready, phase: "waiting_for_user", primaryAction: "sign_in" } as const;
  onboarding.signedOut();
  expect(onboarding.status(signedOut)).toBe(signedOut);
});

it("does not show setup on other platforms, after completion or on a signed-in upgrade", () => {
  for (const platform of ["linux", "win32"] as const) {
    const { onboarding, settings } = setup(platform);
    onboarding.signedInFromWelcome();
    expect(onboarding.status(ready)).toBe(ready);
    expect(settings.read).not.toHaveBeenCalled();
  }
  const { onboarding, settings } = setup("darwin", "done");
  onboarding.signedOut();
  expect(settings.read(macSetupKey)).toBe("done");
  onboarding.signedInFromWelcome();
  expect(settings.write).not.toHaveBeenCalled();
  expect(onboarding.status(ready)).toBe(ready);
  expect(setup().onboarding.status(ready)).toBe(ready);
});

it("restores pending setup on relaunch with an existing credential and a different Rome", () => {
  const { onboarding, settings } = setup();
  onboarding.signedInFromWelcome();
  expect(settings.read(macSetupKey)).toBe("pending");
  expect(createMacOnboarding("darwin", settings).status(ready)).toHaveProperty("macSetup", true);

  const otherRome = { ...ready, dashboardUrl: "https://work.romeos.cc" };
  const afterSwitch = createMacOnboarding("darwin", settings);
  expect(afterSwitch.status(otherRome)).toEqual({ ...otherRome, macSetup: true });
  expect(afterSwitch.complete(otherRome.dashboardUrl, "skip")).toBe(otherRome.dashboardUrl);
  expect(settings.read(macSetupKey)).toBe("done");
  expect(createMacOnboarding("darwin", settings).status(otherRome)).toBe(otherRome);
});

it("only releases deferred navigation after completion has been saved", () => {
  const { onboarding, settings } = setup();
  const destination = `${url}/install-app/listing?source=link`;
  expect(onboarding.deferNavigation(destination)).toBe(false);
  onboarding.signedInFromWelcome();
  expect(onboarding.deferNavigation(destination)).toBe(true);

  settings.write.mockImplementationOnce(() => {
    throw new Error("Database unavailable");
  });
  expect(() => onboarding.complete(url, "skip")).toThrow("Database unavailable");
  expect(onboarding.isDue()).toBe(true);

  expect(onboarding.complete(url, "skip")).toBe(destination);
  expect(settings.read(macSetupKey)).toBe("done");
  expect(settings.read("notifications.requested")).toBe("false");
  expect(onboarding.status(ready)).toBe(ready);
  expect(onboarding.deferNavigation(destination)).toBe(false);
});

it.each([
  { action: "skip", preference: null, presenterFails: false, prompts: false },
  { action: "skip", preference: "true", presenterFails: false, prompts: false },
  { action: "open", preference: null, presenterFails: false, prompts: true },
  { action: "open", preference: "true", presenterFails: true, prompts: true },
  { action: "open", preference: "false", presenterFails: false, prompts: false },
])("completes Mac setup through $action with preference $preference and presenter failure $presenterFails", async ({
  action,
  preference,
  presenterFails,
  prompts,
}) => {
  const { onboarding, settings } = setup();
  if (preference !== null) settings.write("notifications.enabled", preference);
  onboarding.signedInFromWelcome();
  const order: string[] = [];
  const window = {} as BrowserWindow;
  const welcomeFrame = { url: ONBOARDING_URL };
  let runtimeReady = false;
  rs.mocked(Notification.isSupported).mockImplementation(() => {
    order.push(`prompt:${settings.read(macSetupKey)}`);
    if (presenterFails) throw new Error("Presenter unavailable");
    return true;
  });
  registerMacSetupCompletion({
    getOnboardingWindow: (event) => (event.senderFrame === welcomeFrame ? window : null),
    ready: () => runtimeReady,
    complete: (action) => {
      order.push("save");
      return onboarding.complete(url, action);
    },
    stopPermissions: () => {
      order.push("stop");
    },
    navigate: async (_window, destination) => {
      order.push(destination);
    },
  });
  const [channel, handler] = rs.mocked(ipcMain.handle).mock.calls.at(-1)!;
  expect(channel).toBe("onboarding:completeMacSetup");
  const event = (senderFrame: { url: string }, mainFrame = senderFrame) =>
    ({ senderFrame, sender: { mainFrame } }) as IpcMainInvokeEvent;

  expect(() => handler(event({ url }), action)).toThrow("not available");
  await expect(handler(event(welcomeFrame), action)).rejects.toThrow("not open");
  runtimeReady = true;
  expect(() => handler(event({ url: "file:///Rome.app/settings.html" }), action)).toThrow(
    "not available",
  );
  expect(() => handler(event({ ...welcomeFrame }, welcomeFrame), action)).toThrow("not available");
  for (const args of [[], [true], ["other"], [action, "extra"]]) {
    await expect(handler(event(welcomeFrame), ...args)).rejects.toThrow();
  }
  expect(order).toEqual([]);
  expect(Notification.isSupported).not.toHaveBeenCalled();
  await handler(event(welcomeFrame), action);
  expect(order).toEqual(prompts ? ["save", "prompt:done", "stop", url] : ["save", "stop", url]);
  await expect(handler(event(welcomeFrame), "open")).rejects.toThrow("not open");
  expect(Notification.isSupported).toHaveBeenCalledTimes(prompts ? 1 : 0);
  expect(settings.read("notifications.requested")).toBe(
    prompts ? (presenterFails ? null : "true") : "false",
  );
});
