// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import i18n from "@/i18n";
import type { DesktopDeviceStatus } from "@/lib/electron-shell";
import DeviceActivityPage from "./DeviceActivityPage";
import SettingsDialog from "./SettingsDialog";
import SettingsPage from "./SettingsTabPage";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function renderDevices(
  load: () => unknown,
  start?: () => Response | Promise<Response>,
  beforeRender?: () => void,
) {
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input) === "/api/devices/start" && init?.method === "POST" && start) return start();
    if (String(input) === "/api/devices")
      return new Response(JSON.stringify(await load()), {
        headers: { "Content-Type": "application/json" },
      });
    return new Response("{}", { status: 503 });
  });
  beforeRender?.();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings/devices"]}>
        <Routes>
          <Route path="/settings/:tab" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  /** Reads the devices again, as the 15-second poll does. */
  return { client, poll: () => act(() => client.refetchQueries({ queryKey: ["node-devices"] })) };
}

it("lists devices independently of the settings request", async () => {
  renderDevices(() => ({
    connection: "online",
    devices: [
      { id: "one", name: "MacBook", platform: "macos", status: "connected" },
      { id: "two", name: "Desktop", platform: "linux", status: "not_connected" },
    ],
  }));
  expect(await screen.findByText("Not connected")).toBeTruthy();
  expect(screen.getByRole("link", { name: /Desktop/ }).getAttribute("href")).toBe(
    "/settings/devices/two",
  );
});

it("shows a device that could not be checked as unknown", async () => {
  renderDevices(() => ({
    connection: "online",
    devices: [
      { id: "one", name: "MacBook", platform: "macos", status: "connected" },
      { id: "two", name: "Desktop", platform: "linux", status: "unknown" },
    ],
  }));
  expect(await screen.findByText("Unknown")).toBeTruthy();
});

it("drops the device list when a later read cannot reach the service", async () => {
  let failed = false;
  const { poll } = renderDevices(() =>
    failed
      ? { connection: "unavailable", devices: [] }
      : {
          connection: "online",
          devices: [{ id: "mac", name: "Mac", platform: "macos", status: "connected" }],
        },
  );
  expect(await screen.findByText("Mac")).toBeTruthy();
  failed = true;
  await poll();
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.queryByText("Mac")).toBeNull();
});

it("holds the devices page in place while the first read is pending", async () => {
  renderDevices(() => new Promise(() => {}));
  expect(await screen.findByRole("heading", { name: "Devices" })).toBeTruthy();
  // Link device waits for the list, so both draw together.
  expect(screen.queryByRole("button", { name: "Link device" })).toBeNull();
  // The service-recovery page waits for an answer that says the service needs it.
  expect(screen.queryByRole("heading", { name: "Connect a device" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
});

describe("while the first read waits for the devices to answer", () => {
  const last = (devices: unknown[]) => {
    const answer = rs.mocked(fetch).getMockImplementation()!;
    rs.mocked(fetch).mockImplementation(async (input, init) =>
      String(input) === "/api/devices/last"
        ? new Response(JSON.stringify({ devices }), {
            headers: { "Content-Type": "application/json" },
          })
        : answer(input, init),
    );
  };

  it("shows the devices as last read, then who is online now", async () => {
    let finish!: (status: unknown) => void;
    const pending = new Promise((resolve) => (finish = resolve));
    const mac = { id: "mac", name: "Mac", platform: "macos" };
    renderDevices(
      () => pending,
      undefined,
      () => last([{ ...mac, status: "connected" }]),
    );
    expect(await screen.findByText("Mac")).toBeTruthy();
    expect(screen.getByText("Connected")).toBeTruthy();
    finish({ connection: "online", devices: [{ ...mac, status: "not_connected" }] });
    expect(await screen.findByText("Not connected")).toBeTruthy();
    expect(screen.getAllByText("Mac")).toHaveLength(1);
  });

  it("does not take an empty last list for no devices", async () => {
    renderDevices(
      () => new Promise(() => {}),
      undefined,
      () => last([]),
    );
    await waitFor(() =>
      expect(rs.mocked(fetch).mock.calls.map(([url]) => String(url))).toContain(
        "/api/devices/last",
      ),
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.queryByRole("heading", { name: "Connect a device" })).toBeNull();
  });
});

it("keeps the listed devices when a later read fails", async () => {
  let failed = false;
  const { client, poll } = renderDevices(() => {
    if (failed) throw new Error("offline");
    return {
      connection: "online",
      devices: [{ id: "mac", name: "Mac", platform: "macos", status: "connected" }],
    };
  });
  expect(await screen.findByText("Mac")).toBeTruthy();
  failed = true;
  await poll();
  await waitFor(() => expect(client.getQueryState(["node-devices"])?.status).toBe("error"));
  // Let the page render the failed read before checking it.
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(screen.getByText("Mac")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("explains missing authorization instead of reporting zero devices", async () => {
  renderDevices(() => ({
    connection: "not_configured",
    devices: [],
  }));
  expect(await screen.findByText("Not configured")).toBeTruthy();
});

it("drops the device list when the service stops and does not start it on its own", async () => {
  let running = true;
  const { poll } = renderDevices(() =>
    running
      ? {
          connection: "online",
          devices: [{ id: "mac", name: "Mac", platform: "macos", status: "connected" }],
        }
      : { connection: "not_running", devices: [] },
  );
  expect(await screen.findByText("Mac")).toBeTruthy();
  running = false;
  await poll();
  expect(await screen.findByText("Service not running")).toBeTruthy();
  expect(
    screen.getByText("Start the service on this Rome instance to check linked computers."),
  ).toBeTruthy();
  expect(screen.queryByText("Mac")).toBeNull();
  expect(screen.getByRole("button", { name: "Start service" })).toBeTruthy();
  expect(
    rs.mocked(fetch).mock.calls.every(([, init]) => !init?.method || init.method === "GET"),
  ).toBe(true);
});

const DOWNLOAD_URL = "https://romeos.cc/download";
const ROME_NODE_DOCS_URL = "https://romeos.cc/docs/rome/rome-node";

it("lists the platforms to link in the empty list, with the ones Rome lacks as coming soon", async () => {
  renderDevices(() => ({
    connection: "stopped",
    devices: [],
  }));
  const setup = within(await screen.findByRole("region", { name: "Connect a device" }));
  for (const [name, href] of [
    ["macOS", DOWNLOAD_URL],
    ["iOS", DOWNLOAD_URL],
    ["Linux", ROME_NODE_DOCS_URL],
    ["Windows", DOWNLOAD_URL],
  ] as const) {
    const link = setup.getByRole("link", { name });
    expect(link.getAttribute("href")).toBe(href);
    expect(link.getAttribute("target")).toBe("_blank");
  }
  expect(setup.queryByRole("link", { name: /Android/ })).toBeNull();
  expect(setup.getByText("Android").closest("[aria-disabled]")?.textContent).toBe(
    "AndroidComing soon",
  );
  expect(screen.queryByRole("button", { name: "Link device" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Start service" })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("opens the platforms from Link device without asking the backend", async () => {
  renderDevices(() => ({
    connection: "online",
    devices: [{ id: "mac", name: "MacBook", platform: "macos", status: "connected" }],
  }));
  const user = userEvent.setup();
  await screen.findByRole("link", { name: /MacBook/ });
  const callsBefore = rs.mocked(fetch).mock.calls.length;
  await user.click(screen.getByRole("button", { name: "Link device" }));
  const items = await screen.findAllByRole("menuitem");
  expect(items.map((item) => item.textContent)).toEqual([
    "macOS",
    "iOS",
    "Linux",
    "Windows",
    "AndroidComing soon",
  ]);
  expect(items.map((item) => item.getAttribute("href"))).toEqual([
    DOWNLOAD_URL,
    DOWNLOAD_URL,
    ROME_NODE_DOCS_URL,
    DOWNLOAD_URL,
    null,
  ]);
  expect(items[3]?.getAttribute("target")).toBe("_blank");
  expect(items[4]?.hasAttribute("data-disabled")).toBe(true);
  expect(rs.mocked(fetch)).toHaveBeenCalledTimes(callsBefore);
});

it("starts only on explicit click and refreshes server truth after success", async () => {
  let running = false;
  let finish!: () => void;
  const start = rs.fn(
    () =>
      new Promise<Response>((resolve) => {
        finish = () => {
          running = true;
          resolve(new Response(null, { status: 204 }));
        };
      }),
  );
  renderDevices(
    () => ({
      connection: running ? "stopped" : "not_running",
      devices: [],
    }),
    start,
  );
  const connection = within(await screen.findByRole("region", { name: "Rome connection" }));
  const button = connection.getByRole("button", { name: "Start service" });
  expect(screen.getByRole("heading", { name: "Connect a device" })).toBeTruthy();
  expect(start).not.toHaveBeenCalled();
  await userEvent.click(button);
  const pending = await screen.findByRole("button", { name: "Starting…" });
  expect((pending as HTMLButtonElement).disabled).toBe(true);
  await userEvent.click(pending);
  expect(start).toHaveBeenCalledTimes(1);
  finish();
  await waitFor(() => expect(screen.queryByText("Service not running")).toBeNull());
  expect(screen.getByRole("heading", { name: "Connect a device" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Start service" })).toBeNull();
});

it.each([
  ["start_failed", "Could not start the device service"],
  [
    "not_configured",
    "Device access is not configured. Link this Rome instance to Rome Cloud to prepare access.",
  ],
  [
    "incompatible",
    "On the Rome instance, run rome-node daemon stop, then rome-node daemon start. This restarts the shared service and interrupts device requests in progress.",
  ],
])("shows actionable startup errors without automatic retries (%s)", async (error, message) => {
  const start = rs.fn(() => new Response(JSON.stringify({ error }), { status: 503 }));
  renderDevices(
    () => ({
      connection: "not_running",
      devices: [],
    }),
    start,
  );
  await userEvent.click(await screen.findByRole("button", { name: "Start service" }));
  expect((await screen.findByRole("alert")).textContent).toBe(message);
  expect(start).toHaveBeenCalledTimes(1);
});

it("localizes the service recovery and device setup in Chinese", async () => {
  await i18n.changeLanguage("zh-CN");
  try {
    renderDevices(() => ({
      connection: "not_running",
      devices: [],
    }));
    const connection = within(await screen.findByRole("region", { name: "Rome 连接" }));
    expect(connection.getByRole("button", { name: "启动服务" })).toBeTruthy();
    const setup = within(screen.getByRole("region", { name: "连接设备" }));
    expect(setup.getByRole("link", { name: "Linux" }).getAttribute("href")).toBe(
      ROME_NODE_DOCS_URL,
    );
    expect(setup.getAllByText("即将推出")).toHaveLength(1);
  } finally {
    cleanup();
    await i18n.changeLanguage("en");
  }
});

it("opens a device's page with the selected command from the URL", async () => {
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    String(input) === "/api/devices"
      ? new Response(
          JSON.stringify({
            connection: "online",
            devices: [{ id: "one", name: "MacBook", platform: "macos", status: "connected" }],
          }),
          { headers: { "Content-Type": "application/json" } },
        )
      : new Response("{}", { status: 503 }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings/devices/one?command=3"]}>
        <Routes>
          <Route path="/settings/devices/:deviceId" element={<DeviceActivityPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "MacBook" })).toBeTruthy();
});

it("steps back to the devices list on Escape, leaving Settings open", async () => {
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
    String(input) === "/api/devices"
      ? new Response(
          JSON.stringify({
            connection: "online",
            devices: [{ id: "one", name: "MacBook", platform: "macos", status: "connected" }],
          }),
          { headers: { "Content-Type": "application/json" } },
        )
      : new Response("{}", { status: 503 }),
  );
  const close = rs.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings/devices/one"]}>
        <SettingsDialog onClose={close}>
          <Routes>
            <Route path="/settings/devices/:deviceId" element={<DeviceActivityPage />} />
            <Route path="/settings/devices" element={<p>Devices list</p>} />
          </Routes>
        </SettingsDialog>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole("heading", { name: "MacBook" });
  fireEvent.keyDown(document, { key: "Escape" });
  expect(await screen.findByText("Devices list")).toBeTruthy();
  expect(close).not.toHaveBeenCalled();
});

describe("managing a device from its page", () => {
  function renderDevice(
    device: Record<string, unknown>,
    answer: (method: string, url: string) => Response = () => new Response(null, { status: 204 }),
  ) {
    const requests: { method: string; url: string; body: unknown }[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/devices")
        return new Response(
          JSON.stringify({
            connection: "online",
            devices: [{ id: "one", name: "MacBook", platform: "macos", ...device }],
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      if (url.startsWith("/api/devices/one")) {
        const method = init?.method ?? "GET";
        requests.push({
          method,
          url,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        return answer(method, url);
      }
      return new Response("{}", { status: 503 });
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/settings/devices/one"]}>
          <Routes>
            <Route path="/settings/devices/:deviceId" element={<DeviceActivityPage />} />
            <Route path="/settings/devices" element={<p>Devices list</p>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return requests;
  }
  const menu = async (item: string) => {
    await screen.findByRole("heading", { name: "MacBook" });
    await userEvent.click(await screen.findByRole("button", { name: "Device actions" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: item }));
  };

  it("sends a rename to the backend", async () => {
    const requests = renderDevice({ status: "connected" });
    await menu("Rename");
    const field = await screen.findByRole("textbox", { name: "Name" });
    await userEvent.clear(field);
    await userEvent.type(field, "Studio");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(requests).toEqual([
        { method: "PATCH", url: "/api/devices/one", body: { name: "Studio" } },
      ]),
    );
  });

  it("removes a connected device in one request and returns to the list", async () => {
    const requests = renderDevice({ status: "connected" });
    await menu("Remove");
    const dialog = await screen.findByRole("dialog", { name: "Remove MacBook?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("Devices list")).toBeTruthy();
    expect(requests).toEqual([{ method: "DELETE", url: "/api/devices/one", body: undefined }]);
  });

  it("keeps the dialog open and shows the error when the removal fails", async () => {
    renderDevice(
      { status: "connected" },
      () =>
        new Response(JSON.stringify({ error: "device_not_found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await menu("Remove");
    const dialog = await screen.findByRole("dialog", { name: "Remove MacBook?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    expect(await within(dialog).findByText(/has no such device in your account/)).toBeTruthy();
    expect(screen.queryByText("Devices list")).toBeNull();
  });
});

describe("this device in the Mac app", () => {
  const online = () => ({
    connection: "online",
    devices: [{ id: "this-mac", name: "RayBook", platform: "macos", status: "connected" }],
  });

  function installBridge() {
    let listener: ((status: DesktopDeviceStatus) => void) | null = null;
    const bridge = {
      get: rs.fn(
        async (): Promise<DesktopDeviceStatus> => ({
          state: "connected",
          deviceId: "this-mac",
          name: "RayBook.local",
        }),
      ),
      setEnabled: rs.fn(
        async (enabled: boolean): Promise<DesktopDeviceStatus> => ({
          state: enabled ? "connecting" : "disabled",
          deviceId: "this-mac",
          name: "RayBook.local",
        }),
      ),
      onStatus: rs.fn((callback: (status: DesktopDeviceStatus) => void) => {
        listener = callback;
        return () => {
          listener = null;
        };
      }),
    };
    window.rome = { device: bridge };
    return { bridge, push: (status: DesktopDeviceStatus) => listener?.(status) };
  }

  afterEach(() => {
    delete window.rome;
  });

  it("flags this computer's card under its Rome Cloud name and disconnects it", async () => {
    const { bridge } = installBridge();
    renderDevices(online);
    const menu = await screen.findByRole("button", { name: "Device actions" });
    // One card: the flag sits on the account's device, not on a card of its own.
    expect(screen.getAllByText("This device")).toHaveLength(1);
    expect(screen.getAllByText("RayBook")).toHaveLength(1);
    expect(screen.getByText("Connected")).toBeTruthy();
    await userEvent.click(menu);
    await userEvent.click(await screen.findByRole("menuitem", { name: "Disconnect" }));
    await userEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Disconnect" }),
    );
    expect(bridge.setEnabled).toHaveBeenCalledWith(false);
    expect(await screen.findByText("macOS · Turned off")).toBeTruthy();
  });

  it("follows the status the app pushes", async () => {
    const { push } = installBridge();
    renderDevices(online);
    await screen.findByText("Connected");
    act(() => push({ state: "offline", deviceId: "this-mac", name: "RayBook.local" }));
    expect(await screen.findByText("Not connected")).toBeTruthy();
  });

  it("draws the cards once the app names this computer, with it first", async () => {
    const { bridge } = installBridge();
    let answer: (status: DesktopDeviceStatus) => void = () => {};
    bridge.get.mockImplementation(
      () => new Promise<DesktopDeviceStatus>((resolve) => (answer = resolve)),
    );
    renderDevices(() => ({
      ...online(),
      devices: [
        { id: "work", name: "Workstation", platform: "linux", status: "connected" },
        ...online().devices,
      ],
    }));
    await waitFor(() => expect(bridge.get).toHaveBeenCalled());
    // The devices are read, but the order waits for the app.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByText("Workstation")).toBeNull();
    act(() => answer({ state: "connected", deviceId: "this-mac", name: "RayBook.local" }));
    await screen.findByText("Workstation");
    const cards = within(screen.getByRole("list", { name: "Devices" })).getAllByRole("listitem");
    expect(cards[0]!.textContent).toContain("This device");
    expect(cards[1]!.textContent).toContain("Workstation");
  });

  it("draws the devices when the app refuses this page", async () => {
    const { bridge } = installBridge();
    bridge.get.mockRejectedValue(new Error("device:get is not available to this page"));
    renderDevices(online);
    expect(await screen.findByText("RayBook")).toBeTruthy();
    expect(screen.queryByText("This device")).toBeNull();
  });

  it("shows nothing in a browser or in an app without device controls", async () => {
    renderDevices(online);
    await screen.findByText("RayBook");
    expect(screen.queryByText("This device")).toBeNull();
    cleanup();
    window.rome = {};
    renderDevices(online);
    await screen.findByText("RayBook");
    expect(screen.queryByText("This device")).toBeNull();
  });
});
