import { existsSync } from "node:fs";
import type { ConnectOptions, HelperConnection, HelperState } from "@rome-os/node-core/host";
import { beforeEach, expect, it, rs } from "@rstest/core";
import { shell } from "electron";
import { createComputerUseSettings } from "./computer-use-settings";

rs.mock("node:fs", () => ({ existsSync: rs.fn() }));
rs.mock("electron", () => ({
  shell: { openExternal: rs.fn(), showItemInFolder: rs.fn() },
}));

const stagedPath = "/Users/fern/.rome-computer-use/Rome Computer Use.app";

/** The helper's side of the app's connection: it admits the signed app and answers from `state`. */
function fakeHelper({ admits = true, running = true } = {}) {
  const state: HelperState = {
    switch: true,
    allowAnyCaller: false,
    permissions: { accessibility: true, screenRecording: true },
    lease: "idle",
    stopMark: "c3RvcC1tYXJrLTAwMDAwMQ",
  };
  const calls: [string, unknown][] = [];
  const connect = rs.fn(async (options: ConnectOptions) => {
    if (!running)
      throw Object.assign(new Error("helper_unavailable"), { code: "helper_unavailable" });
    const admitted = admits && options.caller.kind === "rome_app";
    return {
      admittedVia: admitted ? "rome_app" : undefined,
      closed: false,
      onClose: () => () => {},
      close: rs.fn(),
      call: async (method: string, params?: { on: boolean }) => {
        calls.push([method, params]);
        if (method === "open_permission_guide") return { opened: true, missing: [] };
        if (method === "set_switch") state.switch = params!.on;
        if (method === "allow_any_caller") state.allowAnyCaller = params!.on;
        if (!admitted)
          return method === "set_switch" ? { switch: false } : { allowAnyCaller: false };
        return { ...state, permissions: { ...state.permissions } };
      },
    } as unknown as HelperConnection;
  });
  return { state, calls, connect };
}

function settings(
  helper: ReturnType<typeof fakeHelper>,
  { enabled = (): boolean => true, kind = "rome_app" as "rome_app" | "other" } = {},
) {
  const preferences = new Map<string, string>();
  const ensure = rs.fn(async () => true);
  const created = createComputerUseSettings(stagedPath, enabled, {
    caller: { kind, version: "1.0.0" },
    helper: { ensure, available: () => true },
    settings: {
      read: (key) => preferences.get(key) ?? null,
      write: (key, value) => {
        preferences.set(key, value);
      },
    },
    connect: helper.connect,
  });
  return { ...created, ensure };
}

beforeEach(() => {
  rs.clearAllMocks();
  rs.mocked(existsSync).mockReturnValue(true);
});

it("reads the switch, Allow any caller and permissions from the helper without starting it", async () => {
  const helper = fakeHelper();
  const computerUse = settings(helper);
  expect(computerUse.status()).toMatchObject({ state: "needs_permission", switchOn: undefined });
  const changed = rs.fn();
  computerUse.onChange(changed);
  await computerUse.refreshPermissions();
  expect(computerUse.status()).toEqual({
    enabled: true,
    helperPresent: true,
    switchOn: true,
    allowAnyCaller: false,
    permissionResult: true,
    permissionsGranted: true,
    state: "on",
  });
  expect(computerUse.grantConfirmed()).toBe(true);
  expect(changed).toHaveBeenCalledTimes(1);
  helper.state.permissions.screenRecording = false;
  await computerUse.refreshPermissions();
  expect(computerUse.status()).toMatchObject({
    state: "needs_permission",
    permissionResult: false,
  });
  expect(computerUse.ensure).not.toHaveBeenCalled();
  expect(helper.connect).toHaveBeenCalledTimes(1);
  expect(helper.connect.mock.calls[0][0]).toMatchObject({ allowUnadmitted: true });
});

it("turns the switch and Allow any caller on and off through the helper", async () => {
  const helper = fakeHelper();
  helper.state.switch = false;
  const computerUse = settings(helper);
  await computerUse.refreshPermissions();
  expect(computerUse.status().state).toBe("not_set_up");
  await computerUse.setSwitch(true);
  expect(computerUse.status().state).toBe("on");
  await computerUse.setAllowAnyCaller(true);
  expect(computerUse.status().allowAnyCaller).toBe(true);
  await computerUse.setAllowAnyCaller(false);
  await computerUse.setSwitch(false);
  expect(computerUse.status()).toMatchObject({ switchOn: false, allowAnyCaller: false });
  expect(helper.calls).toEqual([
    ["state", undefined],
    ["set_switch", { on: true }],
    ["allow_any_caller", { on: true }],
    ["allow_any_caller", { on: false }],
    ["set_switch", { on: false }],
  ]);
});

it("shows nothing it cannot read from a helper that does not admit the app", async () => {
  const helper = fakeHelper({ admits: false });
  const computerUse = settings(helper, { kind: "other" });
  await computerUse.refreshPermissions();
  expect(computerUse.status()).toMatchObject({ switchOn: undefined, permissionResult: undefined });
  expect(helper.calls).toEqual([]);
  await computerUse.setSwitch(false);
  expect(helper.calls).toEqual([["set_switch", { on: false }]]);
});

it("sets up by installing the helper, turning the switch on and opening its guide", async () => {
  const helper = fakeHelper();
  const computerUse = settings(helper);
  await computerUse.setup();
  expect(computerUse.ensure).toHaveBeenCalledTimes(1);
  expect(helper.calls).toEqual([
    ["set_switch", { on: true }],
    ["open_permission_guide", undefined],
  ]);
  expect(shell.openExternal).not.toHaveBeenCalled();
});

it("opens System Settings when the helper does not answer, and reports off while disabled", async () => {
  await settings(fakeHelper({ running: false })).setup();
  expect(shell.openExternal).toHaveBeenCalledWith(expect.stringContaining("Privacy_Accessibility"));
  const helper = fakeHelper();
  const disabled = settings(helper, { enabled: () => false });
  await disabled.refreshPermissions();
  expect(disabled.status()).toMatchObject({ enabled: false, state: "off" });
  expect(helper.connect).not.toHaveBeenCalled();
  rs.mocked(existsSync).mockReturnValue(false);
  disabled.revealHelper();
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
});
