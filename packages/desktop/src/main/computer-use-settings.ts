import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type Caller,
  HelperConnection,
  type HelperSetup,
  type HelperState,
} from "@rome-os/node-core/host";
import { shell } from "electron";
import type { SettingsAccess } from "./app-shims/store";
import { createLogger } from "./logger";

const log = createLogger("computer-use-settings");
const GRANT_CONFIRMED_KEY = "computerUse.grantConfirmed";

const panes = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
} as const;
export type ComputerUsePane = keyof typeof panes;

export type ComputerUseState = "off" | "helper_missing" | "not_set_up" | "needs_permission" | "on";

/**
 * Computer Use as the Mac app shows it. The switch, Allow any caller and the macOS permissions
 * are the helper's: this reads them from the helper and asks the helper to change them, and
 * keeps no copy beyond the last answer it showed.
 */
export function createComputerUseSettings(
  stagedPath: string,
  enabled: () => boolean,
  options: {
    caller: Caller;
    helper?: Pick<HelperSetup, "ensure" | "available">;
    getLocale?: () => string | undefined;
    settings?: SettingsAccess;
    connect?: typeof HelperConnection.open;
  },
) {
  const connect = options.connect ?? ((open) => HelperConnection.open(open));
  const listeners = new Set<() => void>();
  let helperState: HelperState | undefined;
  let connection: HelperConnection | undefined;
  let opening: Promise<HelperConnection> | undefined;
  let reading: Promise<void> | undefined;

  const staged = () => existsSync(join(stagedPath, "Contents/MacOS/RomeComputerUse"));
  const status = () => {
    const active = enabled();
    const helperPresent = staged() || Boolean(options.helper?.available());
    const known = active ? helperState : undefined;
    const permissionResult = known
      ? known.permissions.accessibility && known.permissions.screenRecording
      : undefined;
    const state: ComputerUseState = !active
      ? "off"
      : !helperPresent
        ? "helper_missing"
        : known && !known.switch
          ? "not_set_up"
          : permissionResult
            ? "on"
            : "needs_permission";
    return {
      enabled: active,
      helperPresent,
      switchOn: known?.switch,
      allowAnyCaller: known?.allowAnyCaller,
      permissionResult,
      permissionsGranted: permissionResult === true,
      state,
    };
  };

  let grantConfirmed = options.settings?.read(GRANT_CONFIRMED_KEY) === "true";
  function rememberGrant() {
    if (grantConfirmed) return;
    grantConfirmed = true;
    try {
      options.settings?.write(GRANT_CONFIRMED_KEY, "true");
    } catch (error) {
      log.warn(`Could not save Computer Use grant history (${String(error)})`);
    }
  }
  let published = JSON.stringify(status());
  function publishIfChanged() {
    const current = status();
    if (current.permissionsGranted) rememberGrant();
    const next = JSON.stringify(current);
    if (next === published) return;
    published = next;
    for (const listener of listeners) listener();
  }
  function remember(state: Partial<HelperState>) {
    if ("permissions" in state) helperState = state as HelperState;
    else if (helperState) helperState = { ...helperState, ...state };
    publishIfChanged();
  }

  /** The app's own connection to the helper. `install` stages and starts it first. */
  async function helper(install: boolean): Promise<HelperConnection> {
    if (connection && !connection.closed) return connection;
    if (install && options.helper && !(await options.helper.ensure()))
      throw new Error("The Computer Use helper could not be installed");
    opening ??= connect({
      caller: options.caller,
      locale: options.getLocale?.(),
      allowUnadmitted: true,
    })
      .then((opened) => {
        connection = opened;
        opened.onClose(() => {
          if (connection === opened) connection = undefined;
        });
        return opened;
      })
      .finally(() => {
        opening = undefined;
      });
    return opening;
  }

  /** Reads the helper's state. A helper that is not running reads as unknown, and is not started. */
  function refreshPermissions(): Promise<void> {
    if (!enabled()) {
      helperState = undefined;
      publishIfChanged();
      return Promise.resolve();
    }
    reading ??= helper(false)
      .then((open) =>
        open.admittedVia
          ? open.call("state", undefined)
          : Promise.reject(new Error("not_admitted")),
      )
      .then(remember, () => {
        helperState = undefined;
        publishIfChanged();
      })
      .finally(() => {
        reading = undefined;
      });
    return reading;
  }

  async function setSwitch(on: boolean): Promise<void> {
    const open = await helper(on);
    remember(await open.call("set_switch", { on }));
  }

  /** Turning it on asks the person for Touch ID or their password, in the helper. */
  async function setAllowAnyCaller(on: boolean): Promise<void> {
    const open = await helper(on);
    remember(await open.call("allow_any_caller", { on }));
  }

  /** Turns Computer Use on and opens the helper's guide to the missing permissions. */
  async function setup(): Promise<void> {
    try {
      await setSwitch(true);
      await (await helper(false)).call("open_permission_guide", undefined);
    } catch (error) {
      log.warn(`Could not open the Computer Use permission guide (${String(error)})`);
      await shell.openExternal(panes.accessibility);
    }
  }

  return {
    status,
    grantConfirmed: () => grantConfirmed,
    setup,
    setSwitch,
    setAllowAnyCaller,
    /** Opens a privacy pane of System Settings. */
    open: (pane: ComputerUsePane) => shell.openExternal(panes[pane]),
    revealHelper: () => {
      if (staged()) shell.showItemInFolder(stagedPath);
    },
    refreshPermissions,
    refreshForLifecycle: () => {
      if (enabled()) void refreshPermissions();
    },
    /** Forgets the last state, as when Computer Use is turned off for the device. */
    invalidatePermissions: () => {
      helperState = undefined;
      connection?.close();
      publishIfChanged();
    },
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
