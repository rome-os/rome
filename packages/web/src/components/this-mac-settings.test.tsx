// @rstest-environment jsdom
import { afterEach, beforeAll, expect, it, rs } from "@rstest/core";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import i18n from "@/i18n";
import { desktopMacPermissions, type MacPermissions } from "@/lib/electron-shell";
import SettingsDialog from "@/pages/SettingsDialog";
import { normalizeTab } from "@/pages/SettingsTabPage";
import { ThisMacSettings } from "./this-mac-settings";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  delete window.rome;
});

const snapshot: MacPermissions = {
  notifications: "unknown",
  notificationsPreference: true,
  notificationsRequested: true,
  microphone: "off",
  shareSelection: "denied",
  computerUse: "denied",
  computerUseDeviceEnabled: true,
};

function installBridge(initial = snapshot) {
  let listener: (status: MacPermissions) => void;
  const off = rs.fn();
  const bridge = {
    getAll: rs.fn(async () => initial),
    request: rs.fn(async (_id: keyof MacPermissions) => {}),
    openSystemSettings: rs.fn(async (_id: keyof MacPermissions) => {}),
    onChange: rs.fn((callback: typeof listener) => {
      listener = callback;
      return off;
    }),
  };
  window.rome = { macPermissions: bridge };
  return { bridge, off, publish: (status: MacPermissions) => act(() => listener(status)) };
}

it("offers the tab and resolves its slug only in the Mac dashboard", () => {
  function renderDialog() {
    return render(
      <MemoryRouter initialEntries={["/settings/this-mac"]}>
        <SettingsDialog onClose={() => {}}>{null}</SettingsDialog>
      </MemoryRouter>,
    );
  }

  window.rome = {};
  const browser = renderDialog();
  expect(screen.queryByRole("link", { name: "This Mac" })).toBeNull();
  expect(normalizeTab("this-mac")).toBeNull();
  browser.unmount();

  installBridge();
  renderDialog();
  const sections = screen.getAllByRole("link").map((link) => link.textContent);
  const devices = sections.indexOf("Devices");
  expect(sections.slice(0, devices + 2)).toEqual([
    "General",
    "Team",
    "Connections",
    "Devices",
    "This Mac",
  ]);
  expect(screen.getByRole("link", { name: "This Mac" }).getAttribute("aria-current")).toBe("page");
  expect(normalizeTab("this-mac")).toBe("This Mac");
});

function row(title: string) {
  const node = screen.getByText(title).closest('[data-slot="form-row"]');
  if (!(node instanceof HTMLElement)) throw new Error(`Missing permission row for ${title}`);
  return within(node);
}

it("renders permission states, dispatches the corresponding actions and follows change events", async () => {
  const { bridge, off, publish } = installBridge();
  const view = render(
    <MemoryRouter initialEntries={["/settings/this-mac"]}>
      <ThisMacSettings bridge={desktopMacPermissions()!} />
    </MemoryRouter>,
  );
  await screen.findByText("Needs re-grant");

  const notifications = row("Notifications");
  const microphone = row("Microphone");
  const shareSelection = row("Send selected text to Rome");
  const computerUse = row("Let Rome control this Mac");
  expect(notifications.getByText("On")).toBeTruthy();
  expect(shareSelection.getByText("Turned off in System Settings")).toBeTruthy();
  await userEvent.click(notifications.getByRole("button", { name: "Open System Settings" }));
  await userEvent.click(microphone.getByRole("button", { name: "Turn on" }));
  await userEvent.click(shareSelection.getByRole("button", { name: "Open System Settings" }));
  await userEvent.click(computerUse.getByRole("button", { name: "Re-grant" }));
  expect(bridge.request.mock.calls).toEqual([["microphone"], ["computerUse"]]);
  expect(bridge.openSystemSettings.mock.calls).toEqual([["notifications"], ["shareSelection"]]);

  publish({
    ...snapshot,
    notificationsPreference: false,
    microphone: "unknown",
    computerUse: "waiting",
  });
  expect(microphone.queryByRole("button")).toBeNull();
  expect(microphone.queryByText("On")).toBeNull();
  expect(computerUse.getByText("Waiting for System Settings")).toBeTruthy();
  expect(computerUse.queryByRole("button")).toBeNull();
  await userEvent.click(notifications.getByRole("button", { name: "Turn on" }));
  expect(bridge.request).toHaveBeenLastCalledWith("notifications");

  publish({ ...snapshot, computerUse: "on" });
  expect(computerUse.getByText("On")).toBeTruthy();
  view.unmount();
  expect(off).toHaveBeenCalledTimes(1);
});

it("offers the first notifications prompt after Skip and leaves an unknown Computer Use grant neutral", async () => {
  const { bridge, publish } = installBridge({
    ...snapshot,
    notificationsRequested: false,
    computerUse: "unknown",
  });
  render(
    <MemoryRouter initialEntries={["/settings/this-mac"]}>
      <ThisMacSettings bridge={bridge} />
    </MemoryRouter>,
  );
  await screen.findByText("Turned off in System Settings");
  const notifications = row("Notifications");
  const computerUse = row("Let Rome control this Mac");
  expect(notifications.queryByText("On")).toBeNull();
  expect(computerUse.queryByText("Needs re-grant")).toBeNull();
  expect(computerUse.queryByRole("button")).toBeNull();
  await userEvent.click(notifications.getByRole("button", { name: "Turn on" }));
  expect(bridge.request).toHaveBeenCalledExactlyOnceWith("notifications");
  publish({ ...snapshot, computerUse: "unknown" });
  expect(notifications.getByText("On")).toBeTruthy();
  await userEvent.click(notifications.getByRole("button", { name: "Open System Settings" }));
  expect(bridge.openSystemSettings).toHaveBeenCalledExactlyOnceWith("notifications");
});

it("points Computer Use to Devices when this Mac is disabled as a device", async () => {
  const { bridge } = installBridge({
    ...snapshot,
    computerUse: "off",
    computerUseDeviceEnabled: false,
  });
  render(
    <MemoryRouter initialEntries={["/settings/this-mac"]}>
      <Routes>
        <Route path="/settings/this-mac" element={<ThisMacSettings bridge={bridge} />} />
        <Route path="/settings/devices" element={<div>Devices page</div>} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByText("Turned off in Devices");
  const computerUse = row("Let Rome control this Mac");
  expect(computerUse.queryByRole("button", { name: "Turn on" })).toBeNull();
  await userEvent.click(computerUse.getByRole("button", { name: "Open Devices" }));
  expect(bridge.request).not.toHaveBeenCalled();
  expect(await screen.findByText("Devices page")).toBeTruthy();
});

it("turns Computer Use off and changes Allow any caller through the helper", async () => {
  const { bridge, publish } = installBridge({
    ...snapshot,
    computerUse: "on",
    computerUseSwitch: true,
    computerUseAllowAnyCaller: false,
  });
  const setComputerUse = rs.fn(async (_on: boolean) => {});
  const setAllowAnyCaller = rs.fn(async (_on: boolean) => {});
  Object.assign(bridge, { setComputerUse, setAllowAnyCaller });
  render(
    <MemoryRouter initialEntries={["/settings/this-mac"]}>
      <ThisMacSettings bridge={desktopMacPermissions()!} />
    </MemoryRouter>,
  );
  await screen.findByText("Allow any caller");
  const computerUse = row("Let Rome control this Mac");
  const anyCaller = row("Allow any caller");
  await userEvent.click(computerUse.getByRole("button", { name: "Turn off" }));
  expect(setComputerUse).toHaveBeenCalledExactlyOnceWith(false);
  await userEvent.click(anyCaller.getByRole("button", { name: "Turn on" }));
  expect(setAllowAnyCaller).toHaveBeenLastCalledWith(true);

  publish({
    ...snapshot,
    computerUse: "on",
    computerUseSwitch: true,
    computerUseAllowAnyCaller: true,
  });
  expect(anyCaller.getByText("On")).toBeTruthy();
  await userEvent.click(anyCaller.getByRole("button", { name: "Turn off" }));
  expect(setAllowAnyCaller).toHaveBeenLastCalledWith(false);

  // A helper that does not answer leaves nothing to change.
  publish({ ...snapshot, computerUseAllowAnyCaller: null });
  expect(screen.queryByText("Allow any caller")).toBeNull();
});
