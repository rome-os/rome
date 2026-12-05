import { expect, it, rs } from "@rstest/core";
import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { ONBOARDING_URL } from "./ipc-trust";
import { createMacOnboarding, onboardingStep, registerMacSetupCompletion } from "./mac-onboarding";
import type { RuntimeStatus } from "./runtime/provider";

rs.mock("electron", () => ({ ipcMain: { handle: rs.fn() } }));

const url = "https://ray.romeos.cc";
const ready: RuntimeStatus = {
  phase: "ready",
  title: "",
  detail: "",
  primaryAction: "none",
  dashboardUrl: url,
  lastError: null,
};

function setup(platform: NodeJS.Platform = "darwin", completed: string | null = null) {
  const stored = new Map<string, string>();
  if (completed) stored.set("onboarding.macSetupCompleted", completed);
  const settings = {
    read: rs.fn((key: string) => stored.get(key) ?? null),
    write: rs.fn((key: string, value: string) => {
      stored.set(key, value);
    }),
    transaction: (write: () => void) => write(),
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
  const completed = setup("darwin", "true").onboarding;
  completed.signedInFromWelcome();
  expect(completed.status(ready)).toBe(ready);
  expect(setup().onboarding.status(ready)).toBe(ready);
});

it("restores pending setup on relaunch with an existing credential and a different Rome", () => {
  const { onboarding, settings } = setup();
  onboarding.signedInFromWelcome();
  expect(settings.read("onboarding.macSetupPending")).toBe("true");
  expect(createMacOnboarding("darwin", settings).status(ready)).toHaveProperty("macSetup", true);

  const otherRome = { ...ready, dashboardUrl: "https://work.romeos.cc" };
  const afterSwitch = createMacOnboarding("darwin", settings);
  expect(afterSwitch.status(otherRome)).toEqual({ ...otherRome, macSetup: true });
  expect(afterSwitch.complete(otherRome.dashboardUrl)).toBe(otherRome.dashboardUrl);
  expect(settings.read("onboarding.macSetupPending")).toBe("false");
  expect(createMacOnboarding("darwin", settings).status(otherRome)).toBe(otherRome);
});

it("only releases deferred navigation after the flag has been saved", () => {
  const { onboarding, settings } = setup();
  const destination = `${url}/install-app/listing?source=link`;
  expect(onboarding.deferNavigation(destination)).toBe(false);
  onboarding.signedInFromWelcome();
  expect(onboarding.deferNavigation(destination)).toBe(true);

  settings.write.mockImplementationOnce(() => {
    throw new Error("Database unavailable");
  });
  expect(() => onboarding.complete(url)).toThrow("Database unavailable");
  expect(onboarding.isDue()).toBe(true);

  expect(onboarding.complete(url)).toBe(destination);
  expect(settings.write).toHaveBeenCalledWith("onboarding.macSetupCompleted", "true");
  expect(settings.write).toHaveBeenLastCalledWith("onboarding.macSetupPending", "false");
  expect(onboarding.status(ready)).toBe(ready);
  expect(onboarding.deferNavigation(destination)).toBe(false);
});

it("requires the welcome frame and ready runtime, then saves and stops polling before opening Rome", async () => {
  const { onboarding } = setup();
  onboarding.signedInFromWelcome();
  const order: string[] = [];
  const window = {} as BrowserWindow;
  const welcomeFrame = { url: ONBOARDING_URL };
  let runtimeReady = false;
  registerMacSetupCompletion({
    getOnboardingWindow: (event) => (event.senderFrame === welcomeFrame ? window : null),
    ready: () => runtimeReady,
    complete: () => {
      order.push("save");
      return onboarding.complete(url);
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

  expect(() => handler(event({ url }))).toThrow("not available");
  await expect(handler(event(welcomeFrame))).rejects.toThrow("not open");
  runtimeReady = true;
  expect(() => handler(event({ url: "file:///Rome.app/settings.html" }))).toThrow("not available");
  expect(() => handler(event({ ...welcomeFrame }, welcomeFrame))).toThrow("not available");
  await expect(handler(event(welcomeFrame), true)).rejects.toThrow("not open");
  expect(order).toEqual([]);
  await handler(event(welcomeFrame));
  expect(order).toEqual(["save", "stop", url]);
  await expect(handler(event(welcomeFrame))).rejects.toThrow("not open");
});
