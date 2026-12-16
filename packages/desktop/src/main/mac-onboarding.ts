import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import type { SettingsAccess } from "./app-shims/store";
import { handleFromMacPermissionPage } from "./ipc-trust";
import { createLogger } from "./logger";
import { markNotificationsNotRequested, requestNotificationAuthorization } from "./notifications";
import type { RuntimeStatus } from "./runtime/provider";

// "done" once this computer's step has been finished or skipped. Rome Cloud sign-out
// clears it, so the next account sees the step again. The key replaces
// `onboarding.macSetup`, so a Mac set up by an earlier build sees it once.
const MAC_SETUP_KEY = "onboarding.thisMac";
const log = createLogger("mac-onboarding");
const completionArgs = z.tuple([z.enum(["skip", "open"])]);

export type MacSetupAction = z.infer<typeof completionArgs>[0];

export function onboardingStep(phase: RuntimeStatus["phase"], macSetupDue: boolean) {
  if (phase !== "ready") return "welcome";
  return macSetupDue ? "macSetup" : "dashboard";
}

/**
 * Whether the welcome guide ends on this computer's step: This Mac, with its
 * permissions, or This PC, with the device switch alone.
 */
function hasThisComputerStep(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "win32";
}

export function createMacOnboarding(
  platform: NodeJS.Platform,
  settings: SettingsAccess & { remove(key: string): void },
) {
  const isDue = () => hasThisComputerStep(platform) && settings.read(MAC_SETUP_KEY) !== "done";
  let pendingDestination: string | undefined;

  return {
    status(status: RuntimeStatus): RuntimeStatus {
      return onboardingStep(status.phase, isDue()) === "macSetup"
        ? { ...status, macSetup: true }
        : status;
    },
    isDue,
    signedOut() {
      pendingDestination = undefined;
      if (hasThisComputerStep(platform)) settings.remove(MAC_SETUP_KEY);
    },
    deferNavigation(url: string): boolean {
      if (!isDue()) return false;
      pendingDestination = url;
      return true;
    },
    complete(dashboardUrl: string, action: MacSetupAction): string {
      if (!isDue()) throw new Error("Mac setup is not open.");
      settings.write(MAC_SETUP_KEY, "done");
      const url = pendingDestination ?? dashboardUrl;
      pendingDestination = undefined;
      try {
        if (action === "open") {
          requestNotificationAuthorization(settings);
        } else {
          markNotificationsNotRequested(settings);
        }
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
  complete(action: MacSetupAction): string;
  stopPermissions(window: BrowserWindow): void;
  navigate(window: BrowserWindow, url: string): Promise<void>;
}) {
  handleFromMacPermissionPage("onboarding:completeMacSetup", async (event, ...args) => {
    const [action] = completionArgs.parse(args);
    const window = options.getOnboardingWindow(event);
    if (!window || !options.ready()) throw new Error("Mac setup is not open.");
    const url = options.complete(action);
    options.stopPermissions(window);
    await options.navigate(window, url);
  });
}
