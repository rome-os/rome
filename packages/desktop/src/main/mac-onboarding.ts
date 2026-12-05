import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { handleFromMacPermissionPage } from "./ipc-trust";
import type { SettingsAccess } from "./app-shims/store";
import { createLogger } from "./logger";
import { notificationsEnabled, requestNotificationAuthorization } from "./notifications";
import type { RuntimeStatus } from "./runtime/provider";

const MAC_SETUP_KEY = "onboarding.macSetup";
const log = createLogger("mac-onboarding");

export function onboardingStep(phase: RuntimeStatus["phase"], macSetupDue: boolean) {
  if (phase !== "ready") return "welcome";
  return macSetupDue ? "macSetup" : "dashboard";
}

export function createMacOnboarding(
  platform: NodeJS.Platform,
  settings: SettingsAccess & { remove(key: string): void },
) {
  const isDue = () => platform === "darwin" && settings.read(MAC_SETUP_KEY) === "pending";
  let pendingDestination: string | undefined;

  return {
    signedInFromWelcome() {
      if (platform === "darwin" && settings.read(MAC_SETUP_KEY) !== "done") {
        settings.write(MAC_SETUP_KEY, "pending");
      }
    },
    status(status: RuntimeStatus): RuntimeStatus {
      return onboardingStep(status.phase, isDue()) === "macSetup"
        ? { ...status, macSetup: true }
        : status;
    },
    isDue,
    signedOut() {
      pendingDestination = undefined;
      if (isDue()) settings.remove(MAC_SETUP_KEY);
    },
    deferNavigation(url: string): boolean {
      if (!isDue()) return false;
      pendingDestination = url;
      return true;
    },
    complete(dashboardUrl: string): string {
      if (!isDue()) throw new Error("Mac setup is not open.");
      settings.write(MAC_SETUP_KEY, "done");
      const url = pendingDestination ?? dashboardUrl;
      pendingDestination = undefined;
      try {
        if (notificationsEnabled(settings)) requestNotificationAuthorization();
      } catch (error) {
        log.warn(`Could not request notification authorization (${String(error)})`);
      }
      return url;
    },
  };
}

export function registerMacSetupCompletion(options: {
  getOnboardingWindow(event: IpcMainInvokeEvent): BrowserWindow | null;
  ready(): boolean;
  complete(): string;
  stopPermissions(window: BrowserWindow): void;
  navigate(window: BrowserWindow, url: string): Promise<void>;
}) {
  handleFromMacPermissionPage("onboarding:completeMacSetup", async (event, ...args) => {
    const window = options.getOnboardingWindow(event);
    if (args.length || !window || !options.ready()) throw new Error("Mac setup is not open.");
    const url = options.complete();
    options.stopPermissions(window);
    await options.navigate(window, url);
  });
}
