// @rstest-environment jsdom
import { afterEach, expect, it, rs } from "@rstest/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { type ReactNode, useEffect } from "react";
import { MemoryRouter, Outlet, useLocation } from "react-router-dom";
import { markSessionRead } from "@/lib/chat-api";
import { prepareSettingsPrerender } from "@/lib/settings-prerender";
import App from "./App";

rs.mock("./lib/auth-state", () => ({
  useAuthStateSnapshot: () => ({ bootstrap: { phase: "ready" } }),
}));
rs.mock("./shell/AuthGate", () => ({
  AuthGate: ({ children }: { children: ReactNode }) => children,
}));
rs.mock("./shell/RomeShellLayout", () => ({ RomeShellLayout: Outlet }));
rs.mock("./pages/free/FreePage", () => ({
  default: function MainChat() {
    const { search } = useLocation();
    useEffect(() => {
      void markSessionRead("concierge");
    }, []);
    return <output aria-label="Main Chat">{search}</output>;
  },
}));
rs.mock("./pages/SettingsDialog", () => ({
  default: ({ children, onClose }: { children: ReactNode; onClose: () => void }) => (
    <div>
      <button type="button" onClick={onClose}>
        Close Settings
      </button>
      {children}
    </div>
  ),
}));
rs.mock("./pages/SettingsTabPage", () => ({
  default: function SettingsSection() {
    return <output aria-label="Settings section">{useLocation().pathname}</output>;
  },
}));

const originalLocation = window.location.href;

afterEach(() => {
  cleanup();
  window.dispatchEvent(new Event("rome:settings-open"));
  window.history.replaceState(null, "", originalLocation);
  delete document.documentElement.dataset.romeSettingsPrerender;
  delete document.documentElement.dataset.romeSettingsPrerenderRouting;
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
});

function openPhoneSettings(url: string) {
  rs.spyOn(navigator, "userAgent", "get").mockReturnValue("WebView RomeiOS/1");
  window.history.replaceState(null, "", url);
  prepareSettingsPrerender();
  const fetch = rs.fn().mockImplementation(() => Promise.resolve(Response.json({})));
  rs.stubGlobal("fetch", fetch);
  render(
    <MemoryRouter initialEntries={[window.location.pathname + window.location.search]}>
      <App />
    </MemoryRouter>,
  );
  return fetch;
}

it("leaves the main Chat unread until standalone phone Settings closes", async () => {
  const fetch = openPhoneSettings("/settings/general");
  const close = await screen.findByRole("button", { name: "Close Settings" });
  expect(screen.queryByLabelText("Main Chat")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(close);
  expect(await screen.findByLabelText("Main Chat")).toBeTruthy();
  expect(fetch).toHaveBeenCalledWith(
    "/api/chat/sessions/concierge/read",
    expect.objectContaining({ method: "POST" }),
  );
});

it("keeps the prepared native route's sidebar flag through a redirect and closes to Chat", async () => {
  const fetch = openPhoneSettings("/settings/general?romePrerender=1");
  await screen.findByLabelText("Settings section");
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("rome:host-navigate", {
        detail: {
          path: "/settings/connections/app-keys?hideSidebar=1",
          replace: true,
          settingsNavigationId: "prepared-link",
        },
      }),
    );
  });
  expect(screen.getByLabelText("Settings section").textContent).toBe("/settings/advanced");
  act(() => window.dispatchEvent(new Event("rome:settings-open")));
  expect(screen.queryByLabelText("Main Chat")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));
  expect((await screen.findByLabelText("Main Chat")).textContent).toBe("?hideSidebar=1");
});
