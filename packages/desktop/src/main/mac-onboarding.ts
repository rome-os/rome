import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { handleFromMacPermissionPage } from "./ipc-trust";
import type { SettingsAccess } from "./app-shims/store";
import type { RuntimeStatus } from "./runtime/provider";

const COMPLETED = "onboarding.macSetupCompleted";
const PENDING = "onboarding.macSetupPending";

export function onboardingStep(phase: RuntimeStatus["phase"], macSetupDue: boolean) {
  if (phase !== "ready") return "welcome";
  return macSetupDue ? "macSetup" : "dashboard";
}

export function createMacOnboarding(
  platform: NodeJS.Platform,
  settings: SettingsAccess & { transaction(write: () => void): void },
) {
  const isDue = () =>
    platform === "darwin" &&
    settings.read(PENDING) === "true" &&
    settings.read(COMPLETED) !== "true";
  let pendingDestination: string | undefined;

  return {
    signedInFromWelcome() {
      if (platform === "darwin" && settings.read(COMPLETED) !== "true") {
        settings.write(PENDING, "true");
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
    },
    deferNavigation(url: string): boolean {
      if (!isDue()) return false;
      pendingDestination = url;
      return true;
    },
    complete(dashboardUrl: string): string {
      if (!isDue()) throw new Error("Mac setup is not open.");
      settings.transaction(() => {
        settings.write(COMPLETED, "true");
        settings.write(PENDING, "false");
      });
      const url = pendingDestination ?? dashboardUrl;
      pendingDestination = undefined;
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
