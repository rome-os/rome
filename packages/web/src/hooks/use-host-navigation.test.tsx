// @rstest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { SettingsContentReady, SettingsRedirect } from "@/components/settings-content-ready";
import { prepareSettingsPrerender } from "@/lib/settings-prerender";
import { useHostNavigation } from "./use-host-navigation";

function Harness() {
  useHostNavigation();
  return <LocationProbe />;
}

function LocationProbe() {
  const location = useLocation();
  return (
    <>
      <div data-testid="pathname">{location.pathname}</div>
      <div data-testid="draft">{(location.state as { draft?: string } | null)?.draft ?? ""}</div>
    </>
  );
}

function renderHarness() {
  render(
    <MemoryRouter initialEntries={["/apps/demo"]}>
      <Routes>
        <Route path="*" element={<Harness />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => cleanup());

describe("useHostNavigation", () => {
  it("only marks the prepared route ready for the host request after a canonical redirect", async () => {
    const userAgent = rs.spyOn(navigator, "userAgent", "get").mockReturnValue("WebView RomeiOS/1");
    const original = window.location.href;
    try {
      window.history.replaceState(null, "", "/settings/general?romePrerender=1");
      prepareSettingsPrerender();
      const { container } = render(
        <MemoryRouter initialEntries={["/settings/general"]}>
          <Harness />
          <Routes>
            <Route
              path="/settings/general"
              element={
                <div>
                  <SettingsContentReady />
                </div>
              }
            />
            <Route
              path="/settings/ai-tools"
              element={<SettingsRedirect to="/settings/general" />}
            />
          </Routes>
        </MemoryRouter>,
      );
      expect(container.querySelector("[data-rome-settings-navigation-id]")).toBeNull();
      act(() => {
        window.dispatchEvent(
          new CustomEvent("rome:host-navigate", {
            detail: {
              path: "/settings/ai-tools",
              replace: true,
              settingsNavigationId: "native-request",
            },
          }),
        );
      });
      expect(document.documentElement.dataset.romeSettingsNavigationId).toBe("native-request");
      await waitFor(() =>
        expect(
          container
            .querySelector("[data-rome-settings-ready]")
            ?.getAttribute("data-rome-settings-navigation-id"),
        ).toBe("native-request"),
      );
      expect(screen.getByTestId("pathname").textContent).toBe("/settings/general");
    } finally {
      window.dispatchEvent(new Event("rome:settings-open"));
      delete document.documentElement.dataset.romeSettingsPrerender;
      delete document.documentElement.dataset.romeSettingsPrerenderRouting;
      window.history.replaceState(null, "", original);
      userAgent.mockRestore();
    }
  });

  it("handles same-origin host navigation messages from iframes", async () => {
    renderHarness();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: {
            type: "rome:host-navigate",
            detail: { path: "/chat", state: { draft: "Review this" } },
          },
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId("pathname").textContent).toBe("/chat"));
    expect(screen.getByTestId("draft").textContent).toBe("Review this");
  });

  it("handles same-origin Rome session navigation messages from iframes", async () => {
    renderHarness();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: {
            type: "rome:host-navigate",
            detail: { path: "/sessions/action%3Aexec-1%3Areviewer" },
          },
        }),
      );
    });

    await waitFor(() =>
      expect(screen.getByTestId("pathname").textContent).toBe(
        "/sessions/action%3Aexec-1%3Areviewer",
      ),
    );
  });

  it("opens the main Concierge chat from a same-origin host navigation message", async () => {
    renderHarness();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: { type: "rome:host-navigate", detail: { path: "/message" } },
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId("pathname").textContent).toBe("/message"));
  });

  it("ignores cross-origin host navigation messages", async () => {
    renderHarness();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://example.invalid",
          data: {
            type: "rome:host-navigate",
            detail: { path: "/chat" },
          },
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId("pathname").textContent).toBe("/apps/demo"));
  });

  it("ignores same-origin non-chat host navigation messages", async () => {
    renderHarness();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: window.location.origin,
          data: {
            type: "rome:host-navigate",
            detail: { path: "/settings/connections" },
          },
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId("pathname").textContent).toBe("/apps/demo"));
  });
});
