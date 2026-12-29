// @rstest-environment jsdom
import { loadNewChatDraft, saveNewChatDraft } from "@/lib/new-chat-draft-storage";
import { SIDEBAR_APPS_KEY } from "@/lib/sidebar-apps-storage";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DashboardIdentity } from "@rome/api-types";
import i18n, { getExplicitAppLanguage, selectAppLanguage } from "@/i18n";
import { ThemeProvider } from "@/hooks/use-theme";
import type { DesktopDeviceStatus } from "@/lib/electron-shell";
import { ProfileMenu } from "./ProfileMenu";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
  delete window.rome;
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function mockIdentity(identity: DashboardIdentity) {
  return rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === "/api/auth/me") {
      return new Response(JSON.stringify(identity), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === "/api/auth/logout" && init?.method === "POST") {
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

function renderMenu(props: Parameters<typeof ProfileMenu>[0] = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={["/"]}>
          <ProfileMenu {...props} />
          <LocationProbe />
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

describe("ProfileMenu", () => {
  it("shows the guardian's initial and name — identically for password and cloud sign-in", async () => {
    // Both login methods mint the same session, so both surface as this
    // identity; there is nothing login-method-specific to render.
    mockIdentity({ kind: "guardian", userId: "u1", displayName: "Evan", avatarUrl: null });
    renderMenu();

    await waitFor(() => expect(screen.getByText("E")).toBeTruthy());

    await userEvent.click(screen.getByRole("button", { name: "Account" }));
    expect(await screen.findByText("Evan")).toBeTruthy();
    // The guardian's own row carries no role label.
    expect(screen.queryByText("Guardian")).toBeNull();
    const menuItems = ["Settings", "Feedback", "Log out"].map((name) =>
      screen.getByRole("menuitem", { name }),
    );
    expect(menuItems.every((item) => item.className.includes("text-ui"))).toBe(true);
  });

  it("opens the feedback dialog from the Feedback menu item", async () => {
    mockIdentity({ kind: "guardian", userId: "u1", displayName: "Evan", avatarUrl: null });
    renderMenu();

    await userEvent.click(screen.getByRole("button", { name: "Account" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Feedback" }));

    expect(await screen.findByRole("textbox", { name: "Share feedback" })).toBeTruthy();
  });

  it("shows no role label and no header when the guardian has no display name", async () => {
    mockIdentity({ kind: "guardian", userId: "u1", displayName: null, avatarUrl: null });
    renderMenu();

    const trigger = await screen.findByRole("button", { name: "Account" });
    await waitFor(() => expect(trigger.getAttribute("title")).toBe("Account"));
    expect(screen.queryByText("G")).toBeNull();
    await userEvent.click(trigger);
    expect(await screen.findByRole("menuitem", { name: "Settings" })).toBeTruthy();
    expect(screen.queryByText("Guardian")).toBeNull();
  });

  it("shows a dashboard admin's email", async () => {
    mockIdentity({
      kind: "visitor",
      accountId: "acc-1",
      email: "friend@example.com",
      avatarUrl: null,
    });
    renderMenu();

    await waitFor(() => expect(screen.getByText("F")).toBeTruthy());
    await userEvent.click(screen.getByRole("button", { name: "Account" }));
    expect(await screen.findByText("friend@example.com")).toBeTruthy();
    expect(screen.getByText("Admin")).toBeTruthy();
  });

  it("navigates to /settings from the menu", async () => {
    mockIdentity({ kind: "guardian", userId: "u1", displayName: "Evan", avatarUrl: null });
    renderMenu();

    await userEvent.click(screen.getByRole("button", { name: "Account" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Settings" }));
    await waitFor(() => expect(screen.getByTestId("location").textContent).toBe("/settings"));
  });

  it("logs out via POST /api/auth/logout and leaves for /login", async () => {
    const fetchSpy = mockIdentity({
      kind: "guardian",
      userId: "u1",
      displayName: "Evan",
      avatarUrl: null,
    });
    localStorage.setItem("rome:auth-epoch", "before-logout");
    localStorage.setItem(SIDEBAR_APPS_KEY, JSON.stringify([{ id: "books" }]));
    saveNewChatDraft({
      version: 1,
      text: "private draft",
      projectPath: "default",
      agentMention: null,
      skill: null,
    });
    sessionStorage.setItem("rome:pending-app-remix", "unrelated");
    selectAppLanguage("en");
    expect(getExplicitAppLanguage()).toBe("en");
    const setAppLocale = rs.fn(async () => {});
    rs.stubGlobal("rome", { setAppLocale });
    const assign = rs.fn(() => {
      expect(sessionStorage.getItem("rome:new-chat-draft")).toBeNull();
      expect(localStorage.getItem(SIDEBAR_APPS_KEY)).toBeNull();
      expect(localStorage.getItem("rome:auth-epoch")).toBeTruthy();
      expect(localStorage.getItem("rome:auth-epoch")).not.toBe("before-logout");
      expect(loadNewChatDraft()).toBeNull();
      expect(sessionStorage.getItem("rome:pending-app-remix")).toBe("unrelated");
      expect(getExplicitAppLanguage()).toBeNull();
      expect(setAppLocale).toHaveBeenCalledExactlyOnceWith(null);
    });
    rs.stubGlobal("location", { ...window.location, assign });
    renderMenu();

    await userEvent.click(screen.getByRole("button", { name: "Account" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Log out" }));

    await waitFor(() => {
      expect(
        fetchSpy.mock.calls.some(
          ([input, init]) => String(input) === "/api/auth/logout" && init?.method === "POST",
        ),
      ).toBe(true);
    });
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/login"));
    selectAppLanguage("zh-CN");
    expect(getExplicitAppLanguage()).toBe("zh-CN");
    expect(setAppLocale).toHaveBeenLastCalledWith("zh-CN");
    await i18n.changeLanguage("en");
  });

  it("shows the guardian's email, and sends a switch to Rome Cloud's account list", async () => {
    const fetchSpy = rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const body =
        url === "/api/auth/me"
          ? {
              kind: "guardian",
              userId: "u1",
              displayName: "Evan",
              avatarUrl: null,
              email: "evan@example.com",
              canSwitchAccount: true,
            }
          : // No URL comes back, so the test page stays where it is.
            {};
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    renderMenu();

    await userEvent.click(screen.getByRole("button", { name: "Account" }));
    expect(await screen.findByText("evan@example.com")).toBeTruthy();
    await userEvent.click(screen.getByRole("menuitem", { name: "Switch account" }));

    await waitFor(() => {
      const call = fetchSpy.mock.calls.find(([input]) => String(input) === "/api/auth/cloud/start");
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({ chooseAccount: true });
    });
  });

  it("opens the Rome Cloud dashboard in a new tab", async () => {
    mockIdentity({
      kind: "guardian",
      userId: "u1",
      displayName: "Evan",
      avatarUrl: null,
      cloudDashboardUrl: "https://cloud.example.com/dashboard",
    });
    renderMenu();

    await userEvent.click(screen.getByRole("button", { name: "Account" }));
    const item = await screen.findByRole("menuitem", { name: "Rome Cloud" });
    expect(item.getAttribute("href")).toBe("https://cloud.example.com/dashboard");
    expect(item.getAttribute("target")).toBe("_blank");
  });

  describe("Switch Rome", () => {
    const cloudGuardian: DashboardIdentity = {
      kind: "guardian",
      userId: "u1",
      displayName: "Evan",
      avatarUrl: null,
      cloudDashboardUrl: "https://cloud.example.com/dashboard",
    };

    async function openAccountMenu(others: () => Response | Promise<Response>) {
      const fetchSpy = mockIdentity(cloudGuardian);
      const answer = fetchSpy.getMockImplementation();
      fetchSpy.mockImplementation(async (input, init) =>
        String(input) === "https://cloud.example.com/api/instances/others"
          ? others()
          : answer!(input, init),
      );
      renderMenu();
      await waitFor(() =>
        expect(fetchSpy).toHaveBeenCalledWith("https://cloud.example.com/api/instances/others", {
          credentials: "include",
        }),
      );
      await userEvent.click(screen.getByRole("button", { name: "Account" }));
      await screen.findByRole("menuitem", { name: "Rome Cloud" });
    }

    it("sits right below Rome Cloud and opens Rome Cloud's own list in a frame", async () => {
      await openAccountMenu(() => Response.json({ others: true }));
      const item = await screen.findByRole("menuitem", { name: "Switch Rome" });
      const names = screen.getAllByRole("menuitem").map((entry) => entry.textContent);
      expect(names.indexOf("Switch Rome")).toBe(names.indexOf("Rome Cloud") + 1);

      await userEvent.click(item);
      const frame = (await screen.findByTitle("Switch Rome")) as HTMLIFrameElement;
      const url = new URL(frame.src);
      expect(url.origin + url.pathname).toBe("https://cloud.example.com/instances/switcher");
      expect(url.searchParams.get("origin")).toBe(window.location.origin);
      expect(screen.getByText("Loading your Romes…")).toBeTruthy();

      const say = (type: string, origin = "https://cloud.example.com") =>
        act(() => {
          window.dispatchEvent(
            new MessageEvent("message", { data: { type }, origin, source: frame.contentWindow }),
          );
        });
      say("rome-switcher:ready", "https://evil.example.com");
      expect(screen.queryByText("Loading your Romes…")).toBeTruthy();
      say("rome-switcher:ready");
      expect(screen.queryByText("Loading your Romes…")).toBeNull();
      say("rome-switcher:close");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    });

    it.each([
      ["there is no other Rome", () => Response.json({ others: false })],
      ["Rome Cloud has no such list yet", () => new Response("", { status: 404 })],
      ["Rome Cloud cannot be reached", () => Promise.reject(new TypeError("Failed to fetch"))],
    ])("is left out, and the rest of the menu works, when %s", async (_, others) => {
      await openAccountMenu(others);
      expect(screen.queryByRole("menuitem", { name: "Switch Rome" })).toBeNull();
      expect(screen.getByRole("menuitem", { name: "Settings" })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "Log out" })).toBeTruthy();
    });
  });

  it("offers no Rome Cloud dashboard to a session with no Rome Cloud account", async () => {
    mockIdentity({ kind: "guardian", userId: "u1", displayName: "Evan", avatarUrl: null });
    renderMenu();

    await userEvent.click(screen.getByRole("button", { name: "Account" }));
    await screen.findByRole("menuitem", { name: "Log out" });
    expect(screen.queryByRole("menuitem", { name: "Rome Cloud" })).toBeNull();
  });

  it("shows the email of a guardian with no name, once", async () => {
    mockIdentity({
      kind: "guardian",
      userId: "u1",
      displayName: null,
      avatarUrl: null,
      email: "evan@example.com",
    });
    renderMenu();

    await userEvent.click(screen.getByRole("button", { name: "Account" }));
    await screen.findByRole("menuitem", { name: "Log out" });
    expect(screen.getAllByText("evan@example.com")).toHaveLength(1);
  });

  it("offers no switch when Rome Cloud cannot sign another account in", async () => {
    mockIdentity({ kind: "guardian", userId: "u1", displayName: "Evan", avatarUrl: null });
    renderMenu();

    await userEvent.click(screen.getByRole("button", { name: "Account" }));
    await screen.findByRole("menuitem", { name: "Log out" });
    expect(screen.queryByRole("menuitem", { name: "Switch account" })).toBeNull();
  });

  it("renders the cloud avatar when one is available", async () => {
    class LoadedImage extends EventTarget {
      complete = true;
      naturalWidth = 32;
      src = "";
    }
    rs.stubGlobal("Image", LoadedImage);
    mockIdentity({
      kind: "guardian",
      userId: "u1",
      displayName: "Evan",
      avatarUrl: "https://example.com/avatar.png",
    });
    const view = renderMenu();

    await waitFor(() => {
      const image = view.container.querySelector('[data-slot="avatar-image"]');
      expect(image?.getAttribute("src")).toBe("https://example.com/avatar.png");
    });
  });

  describe("in the Mac app", () => {
    type DeviceState = Exclude<DesktopDeviceStatus, { state: "off" }>["state"];

    const status = (state: DeviceState): DesktopDeviceStatus => ({
      state,
      deviceId: "d1",
      name: "Macbook",
    });

    function installBridge(initial: DesktopDeviceStatus) {
      let listener: ((next: DesktopDeviceStatus) => void) | null = null;
      const bridge = {
        get: rs.fn(async () => initial),
        setEnabled: rs.fn(async (enabled: boolean) => status(enabled ? "connecting" : "disabled")),
        openAuditLog: rs.fn(async () => undefined),
        onStatus: rs.fn((callback: (next: DesktopDeviceStatus) => void) => {
          listener = callback;
          return () => {
            listener = null;
          };
        }),
      };
      window.rome = { device: bridge };
      return { bridge, push: (next: DesktopDeviceStatus) => listener?.(next) };
    }

    const dot = () => document.querySelector('[data-slot="computer-dot"]');
    const guardian = () =>
      mockIdentity({ kind: "guardian", userId: "u1", displayName: "Evan", avatarUrl: null });

    async function openMenu() {
      await userEvent.click(screen.getByRole("button", { name: "Account" }));
      return screen.findByRole("menuitemcheckbox", { name: "Let Rome use this Mac" });
    }

    it("offers no Let Rome use this Mac row in a browser or while the app is signed out", async () => {
      guardian();
      renderMenu();
      await userEvent.click(screen.getByRole("button", { name: "Account" }));
      await screen.findByRole("menuitem", { name: "Settings" });
      expect(screen.queryByRole("menuitemcheckbox")).toBeNull();
      expect(dot()).toBeNull();
      cleanup();

      const { bridge } = installBridge({ state: "off" });
      renderMenu();
      await waitFor(() => expect(bridge.get).toHaveBeenCalled());
      await userEvent.click(screen.getByRole("button", { name: "Account" }));
      await screen.findByRole("menuitem", { name: "Settings" });
      expect(screen.queryByRole("menuitemcheckbox")).toBeNull();
    });

    it.each([
      ["connected", "bg-success"],
      ["connecting", "motion-safe:animate-pulse"],
      ["offline", "bg-subtle-foreground"],
      ["disabled", null],
    ] as const)("draws the %s dot on the avatar of the bare rail", async (state, dotClass) => {
      guardian();
      installBridge(status(state));
      renderMenu();
      await screen.findByText("E");
      if (dotClass) await waitFor(() => expect(dot()?.className).toContain(dotClass));
      else {
        await waitFor(() => expect(screen.getByRole("button", { name: "Account" }).title).toBe(""));
        expect(dot()).toBeNull();
      }
    });

    it.each([
      ["connected", "Rome can use this Mac"],
      ["offline", "Rome cannot reach this Mac right now"],
      ["disabled", "Rome cannot use this Mac"],
    ] as const)("says the %s state in a tooltip on the bare rail", async (state, label) => {
      guardian();
      installBridge(status(state));
      renderMenu({ tooltipSide: "right" });
      const trigger = screen.getByRole("button", { name: "Account" });
      await waitFor(() => expect(trigger.hasAttribute("title")).toBe(false));
      await userEvent.hover(trigger);
      expect((await screen.findByRole("tooltip")).textContent).toBe(label);
      expect(
        document.querySelector('[data-slot="tooltip-content"]')?.getAttribute("data-side"),
      ).toBe("right");
    });

    it("says a limited connection apart from the switch", async () => {
      guardian();
      installBridge({ ...status("disabled"), connection: "connected", computerUse: false });
      renderMenu();
      const trigger = screen.getByRole("button", { name: "Account" });
      await waitFor(() => expect(trigger.hasAttribute("title")).toBe(false));
      await userEvent.hover(trigger);
      expect((await screen.findByRole("tooltip")).textContent).toBe("Connected · Off");
    });

    it("keeps the tooltip away after the menu closes", async () => {
      guardian();
      installBridge(status("connected"));
      renderMenu();
      const trigger = screen.getByRole("button", { name: "Account" });
      await waitFor(() => expect(trigger.hasAttribute("title")).toBe(false));
      await openMenu();
      expect(screen.queryByRole("tooltip")).toBeNull();
      // Escape returns focus to the trigger, which must not open the tooltip.
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menuitemcheckbox")).toBeNull());
      await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(screen.queryByRole("tooltip")).toBeNull();
    });

    it.each([
      ["connected", "Connected", "bg-success"],
      ["connecting", "Connecting…", "bg-warning"],
      ["offline", "Not connected", "bg-subtle-foreground"],
      ["disabled", "Off", null],
    ] as const)("writes the %s state under the name on the labelled rail", async (state, words, dotClass) => {
      guardian();
      installBridge(status(state));
      renderMenu({ labelled: true });
      expect(await screen.findByText(words)).toBeTruthy();
      expect(screen.getByText("Evan")).toBeTruthy();
      expect(document.querySelector('[data-slot="avatar"] [data-slot="computer-dot"]')).toBeNull();
      if (dotClass) expect(dot()?.className).toContain(dotClass);
      else expect(dot()).toBeNull();
      expect(
        screen.getByRole("button", { name: "Account" }).getAttribute("aria-describedby"),
      ).toBeTruthy();
    });

    it("writes the state in Chinese", async () => {
      await i18n.changeLanguage("zh-CN");
      try {
        guardian();
        installBridge(status("offline"));
        renderMenu({ labelled: true });
        expect(await screen.findByText("未连接")).toBeTruthy();
        await userEvent.click(screen.getByRole("button", { name: "账户" }));
        expect(
          await screen.findByRole("menuitemcheckbox", { name: "让 Rome 使用这台 Mac" }),
        ).toBeTruthy();
      } finally {
        await i18n.changeLanguage("en");
      }
    });

    it("follows the status the app pushes", async () => {
      guardian();
      const { push } = installBridge(status("connected"));
      renderMenu({ labelled: true });
      await screen.findByText("Connected");
      act(() => push(status("offline")));
      expect(await screen.findByText("Not connected")).toBeTruthy();
    });

    it("turns Let Rome use this Mac off from the menu and keeps the menu open", async () => {
      guardian();
      const { bridge } = installBridge(status("connected"));
      renderMenu();
      const row = await openMenu();
      expect(row.getAttribute("aria-checked")).toBe("true");
      await userEvent.click(row);
      expect(bridge.setEnabled).toHaveBeenCalledWith(false);
      await waitFor(() => expect(row.getAttribute("aria-checked")).toBe("false"));
      expect(screen.getByRole("menuitem", { name: "Settings" })).toBeTruthy();
    });

    it("turns a disabled computer on", async () => {
      guardian();
      const { bridge } = installBridge(status("disabled"));
      renderMenu();
      const row = await openMenu();
      expect(row.getAttribute("aria-checked")).toBe("false");
      await userEvent.click(row);
      expect(bridge.setEnabled).toHaveBeenCalledWith(true);
    });

    it("disables the row while a change is applied", async () => {
      guardian();
      const { bridge } = installBridge(status("connected"));
      let finish: (next: DesktopDeviceStatus) => void = () => {};
      bridge.setEnabled.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
      renderMenu();
      const row = await openMenu();
      await userEvent.click(row);
      await waitFor(() => expect(row.hasAttribute("data-disabled")).toBe(true));
      act(() => finish(status("disabled")));
      await waitFor(() => expect(row.hasAttribute("data-disabled")).toBe(false));
    });

    function installPermissions(computerUse: string, extra: Record<string, unknown> = {}) {
      const permissions = {
        notifications: "unknown",
        microphone: "off",
        shareSelection: "off",
        computerUse,
        notificationsPreference: true,
        notificationsRequested: false,
        computerUseDeviceEnabled: true,
        computerUseAvailable: true,
        ...extra,
      };
      const macPermissions = {
        getAll: rs.fn(async () => permissions),
        request: rs.fn(async () => undefined),
        openSystemSettings: rs.fn(async () => undefined),
        onChange: rs.fn(() => () => {}),
      };
      (window.rome as Record<string, unknown>).macPermissions = macPermissions;
      return macPermissions;
    }

    it.each([
      "off",
      "denied",
      "waiting",
    ])("keeps the switch and adds Grant access beside it while a macOS grant is %s", async (computerUse) => {
      guardian();
      const { bridge } = installBridge(status("connected"));
      const permissions = installPermissions(computerUse);
      renderMenu();
      await userEvent.click(screen.getByRole("button", { name: "Account" }));
      const grant = await screen.findByRole("button", { name: "Grant access" });
      const row = screen.getByRole("menuitemcheckbox", { name: /Let Rome use this Mac/ });
      expect(row.getAttribute("aria-checked")).toBe("true");
      await userEvent.hover(grant);
      expect(
        (
          await screen.findAllByText(
            "Permissions are incomplete, so Computer Use can't work fully.",
          )
        ).length,
      ).toBeGreaterThan(0);
      await userEvent.click(grant);
      expect(permissions.request).toHaveBeenCalledWith("computerUse");
      expect(bridge.setEnabled).not.toHaveBeenCalled();
    });

    it("offers no Grant access while the switch is off", async () => {
      guardian();
      installBridge(status("disabled"));
      installPermissions("off", { computerUseDeviceEnabled: false });
      renderMenu();
      await openMenu();
      expect(screen.queryByRole("button", { name: "Grant access" })).toBeNull();
    });

    it("keeps the switch once the grants are on, or where this Mac cannot run Computer Use", async () => {
      guardian();
      installBridge(status("connected"));
      installPermissions("on");
      renderMenu();
      expect(await openMenu()).toBeTruthy();
      cleanup();
      installBridge(status("connected"));
      installPermissions("off", { computerUseAvailable: false });
      renderMenu();
      expect(await openMenu()).toBeTruthy();
    });

    it("turns Keep display on on below the switch, only while Rome may use this Mac", async () => {
      guardian();
      const { bridge } = installBridge({ ...status("connected"), keepDisplayOn: false });
      const setKeepDisplayOn = rs.fn(async (on: boolean) => ({
        ...status("connected"),
        keepDisplayOn: on,
      }));
      Object.assign(bridge, { setKeepDisplayOn });
      renderMenu();
      await openMenu();
      const row = screen.getByRole("menuitemcheckbox", { name: "Keep display on" });
      const rows = screen.getAllByRole("menuitemcheckbox");
      expect(rows.map((item) => item.textContent)).toEqual([
        "Let Rome use this Mac",
        "Keep display on",
      ]);
      expect(row.getAttribute("aria-checked")).toBe("false");
      await userEvent.click(row);
      expect(setKeepDisplayOn).toHaveBeenCalledExactlyOnceWith(true);
      await waitFor(() => expect(row.getAttribute("aria-checked")).toBe("true"));
      cleanup();

      const off = installBridge({ ...status("disabled"), keepDisplayOn: true });
      Object.assign(off.bridge, { setKeepDisplayOn });
      renderMenu();
      await openMenu();
      expect(screen.queryByRole("menuitemcheckbox", { name: "Keep display on" })).toBeNull();
    });

    it("offers Keep display on while a macOS grant is missing", async () => {
      guardian();
      const { bridge } = installBridge({ ...status("connected"), keepDisplayOn: true });
      Object.assign(bridge, { setKeepDisplayOn: rs.fn() });
      installPermissions("off");
      renderMenu();
      await userEvent.click(screen.getByRole("button", { name: "Account" }));
      await screen.findByRole("button", { name: "Grant access" });
      const keep = screen.getByRole("menuitemcheckbox", { name: "Keep display on" });
      expect(keep.getAttribute("aria-checked")).toBe("true");
    });

    it("offers no Keep display on in an app without it", async () => {
      guardian();
      installBridge(status("connected"));
      renderMenu();
      await openMenu();
      expect(screen.queryByRole("menuitemcheckbox", { name: "Keep display on" })).toBeNull();
    });

    it("signs out through the app and offers no account switch", async () => {
      const fetchSpy = mockIdentity({
        kind: "guardian",
        userId: "u1",
        displayName: "Evan",
        avatarUrl: null,
        email: "evan@example.com",
        canSwitchAccount: true,
      } as DashboardIdentity);
      const { bridge } = installBridge(status("connected"));
      let confirmed = false;
      const signOut = rs.fn(async () => confirmed);
      (window.rome as Record<string, unknown>).account = {
        renewSession: rs.fn(async () => true),
        signOut,
      };
      renderMenu();
      await waitFor(() => expect(bridge.get).toHaveBeenCalled());
      await userEvent.click(screen.getByRole("button", { name: "Account" }));
      const logOut = await screen.findByRole("menuitem", { name: "Log out" });
      expect(screen.queryByRole("menuitem", { name: "Switch account" })).toBeNull();

      // Cancelled in the app's dialog, the item works again.
      await userEvent.click(logOut);
      await waitFor(() => expect(signOut).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(logOut.getAttribute("aria-disabled")).toBeNull());
      confirmed = true;
      await userEvent.click(logOut);
      await waitFor(() => expect(signOut).toHaveBeenCalledTimes(2));
      expect(fetchSpy.mock.calls.some(([input]) => String(input) === "/api/auth/logout")).toBe(
        false,
      );
    });

    it("leaves the Computer use log to the app's own menus", async () => {
      guardian();
      installBridge(status("connected"));
      renderMenu();
      await openMenu();
      expect(screen.queryByText("Computer use log")).toBeNull();
    });
  });
});
