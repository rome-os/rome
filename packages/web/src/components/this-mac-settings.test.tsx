// @rstest-environment jsdom
import { QueryClientProvider, QueryClient } from "@tanstack/react-query";
import { afterEach, beforeAll, expect, it, rs } from "@rstest/core";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import i18n from "@/i18n";
import {
  type DesktopDeviceStatus,
  desktopMacPermissions,
  type MacPermissions,
} from "@/lib/electron-shell";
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
  window.rome = { ...(window.rome as object | undefined), macPermissions: bridge };
  return { bridge, off, publish: (status: MacPermissions) => act(() => listener(status)) };
}

it("offers the tab and resolves its slug only in the Mac dashboard", () => {
  function renderDialog() {
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/settings/this-mac"]}>
          <SettingsDialog onClose={() => {}}>{null}</SettingsDialog>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  window.rome = {};
  const browser = renderDialog();
  expect(screen.queryByRole("link", { name: "Permissions" })).toBeNull();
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
    "Permissions",
  ]);
  expect(screen.getByRole("link", { name: "Permissions" }).getAttribute("aria-current")).toBe(
    "page",
  );
  expect(normalizeTab("this-mac")).toBe("This Mac");
});

function row(title: string) {
  const node = screen.getByText(title).closest('[data-slot="form-row"]');
  if (!(node instanceof HTMLElement)) throw new Error(`Missing permission row for ${title}`);
  return within(node);
}

function installDevice(initial: DesktopDeviceStatus) {
  let listener: ((status: DesktopDeviceStatus) => void) | null = null;
  let current = initial;
  const apply = (next: DesktopDeviceStatus) => {
    current = next;
    act(() => listener?.(next));
    return next;
  };
  const device = {
    get: rs.fn(async () => current),
    setEnabled: rs.fn(async (enabled: boolean) =>
      apply({ ...current, state: enabled ? "connected" : "disabled" } as DesktopDeviceStatus),
    ),
    setKeepDisplayOn: rs.fn(async (on: boolean) =>
      apply({ ...current, keepDisplayOn: on } as DesktopDeviceStatus),
    ),
    onStatus: rs.fn((callback: (status: DesktopDeviceStatus) => void) => {
      listener = callback;
      return () => {
        listener = null;
      };
    }),
  };
  window.rome = { ...(window.rome as object | undefined), device };
  return device;
}

const mac = (state: "connected" | "disabled", keepDisplayOn = false): DesktopDeviceStatus => ({
  state,
  deviceId: "d1",
  name: "RayBook",
  keepDisplayOn,
});

function renderPage(bridge = desktopMacPermissions()!) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={["/settings/this-mac"]}>
        <ThisMacSettings bridge={bridge} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const titles = () =>
  Array.from(document.querySelectorAll('[data-slot="form-row"] [data-slot="form-row-label"]')).map(
    (label) => label.textContent,
  );

it("renders permission states, dispatches the corresponding actions and follows change events", async () => {
  const { bridge, off, publish } = installBridge();
  const view = renderPage();
  await screen.findAllByText("Turned off in System Settings");

  const notifications = row("Notifications");
  const microphone = row("Microphone");
  const shareSelection = row("Send selected text to Rome");
  expect(notifications.getByText("On")).toBeTruthy();
  expect(shareSelection.getByText("Turned off in System Settings")).toBeTruthy();
  await userEvent.click(notifications.getByRole("button", { name: "Open System Settings" }));
  await userEvent.click(microphone.getByRole("button", { name: "Turn on" }));
  await userEvent.click(shareSelection.getByRole("button", { name: "Open System Settings" }));
  expect(bridge.request.mock.calls).toEqual([["microphone"]]);
  expect(bridge.openSystemSettings.mock.calls).toEqual([["notifications"], ["shareSelection"]]);

  publish({ ...snapshot, notificationsPreference: false, microphone: "unknown" });
  expect(microphone.queryByRole("button")).toBeNull();
  expect(microphone.queryByText("On")).toBeNull();
  await userEvent.click(notifications.getByRole("button", { name: "Turn on" }));
  expect(bridge.request).toHaveBeenLastCalledWith("notifications");
  view.unmount();
  expect(off).toHaveBeenCalledTimes(1);
});

it("offers the first notifications prompt after Skip", async () => {
  const { bridge, publish } = installBridge({ ...snapshot, notificationsRequested: false });
  renderPage(bridge);
  await screen.findAllByText("Turned off in System Settings");
  const notifications = row("Notifications");
  expect(notifications.queryByText("On")).toBeNull();
  await userEvent.click(notifications.getByRole("button", { name: "Turn on" }));
  expect(bridge.request).toHaveBeenCalledExactlyOnceWith("notifications");
  publish(snapshot);
  expect(notifications.getByText("On")).toBeTruthy();
  await userEvent.click(notifications.getByRole("button", { name: "Open System Settings" }));
  expect(bridge.openSystemSettings).toHaveBeenCalledExactlyOnceWith("notifications");
});

it("puts Let Rome use this Mac and Keep display on under Notifications", async () => {
  installDevice(mac("connected"));
  installBridge({ ...snapshot, computerUse: "on" });
  renderPage();
  await screen.findByText("Keep display on");
  expect(titles()).toEqual([
    "Notifications",
    "Let Rome use this Mac",
    "Keep display on",
    "Microphone",
    "Send selected text to Rome",
  ]);
});

it("turns this Mac on with the switch, offers Keep display on, and adds Grant access while a grant is missing", async () => {
  const device = installDevice(mac("disabled"));
  const { bridge, publish } = installBridge({
    ...snapshot,
    computerUse: "off",
    computerUseDeviceEnabled: false,
  });
  renderPage(bridge);
  const toggle = await screen.findByRole("switch", { name: "Let Rome use this Mac" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByRole("button", { name: "Grant access" })).toBeNull();
  expect(screen.queryByText("Keep display on")).toBeNull();

  await userEvent.click(toggle);
  expect(device.setEnabled).toHaveBeenCalledExactlyOnceWith(true);
  publish({ ...snapshot, computerUse: "off", computerUseDeviceEnabled: true });
  const thisMac = row("Let Rome use this Mac");
  expect(thisMac.getByRole("switch").getAttribute("aria-checked")).toBe("true");
  const keep = screen.getByRole("switch", { name: "Keep display on" });
  await userEvent.click(keep);
  expect(device.setKeepDisplayOn).toHaveBeenCalledExactlyOnceWith(true);
  await waitFor(() => expect(keep.getAttribute("aria-checked")).toBe("true"));

  await userEvent.click(thisMac.getByRole("button", { name: "Grant access" }));
  expect(bridge.request).toHaveBeenCalledExactlyOnceWith("computerUse");
  expect(device.setEnabled).toHaveBeenCalledTimes(1);
  publish({ ...snapshot, computerUse: "on" });
  expect(thisMac.queryByRole("button", { name: "Grant access" })).toBeNull();
  expect(keep.getAttribute("aria-checked")).toBe("true");

  await userEvent.click(thisMac.getByRole("switch"));
  expect(device.setEnabled).toHaveBeenLastCalledWith(false);
  await waitFor(() => expect(screen.queryByText("Keep display on")).toBeNull());
});

it("keeps the switch where this Mac cannot run Computer Use or the grant is still unknown", async () => {
  installDevice(mac("connected"));
  installBridge({ ...snapshot, computerUse: "off", computerUseAvailable: false });
  renderPage();
  expect(await screen.findByRole("switch", { name: "Let Rome use this Mac" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Grant access" })).toBeNull();
  cleanup();
  delete window.rome;

  installDevice(mac("connected"));
  installBridge({ ...snapshot, computerUse: "unknown" });
  renderPage();
  expect(await screen.findByRole("switch", { name: "Let Rome use this Mac" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Grant access" })).toBeNull();
});

it("shows no Let Rome use this Mac row while the app offers no device", async () => {
  installBridge();
  renderPage();
  await screen.findAllByText("Turned off in System Settings");
  expect(screen.queryByText("Let Rome use this Mac")).toBeNull();
  expect(screen.queryByText("Keep display on")).toBeNull();
});
