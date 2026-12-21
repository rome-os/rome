// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { toast } from "sonner";
import i18n from "@/i18n";
import { prepareSettingsPrerender } from "@/lib/settings-prerender";
import SettingsPage from "./SettingsTabPage";

rs.mock("sonner", () => ({
  toast: Object.assign(
    rs.fn(() => "toast-id"),
    {
      success: rs.fn(),
      error: rs.fn(),
      dismiss: rs.fn(),
    },
  ),
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

const originalLocation = window.location.href;

afterEach(() => {
  cleanup();
  window.dispatchEvent(new Event("rome:settings-open"));
  window.history.replaceState(null, "", originalLocation);
  delete document.documentElement.dataset.romeSettingsPrerender;
  delete document.documentElement.dataset.romeSettingsPrerenderRouting;
  rs.restoreAllMocks();
  rs.clearAllMocks();
});

function response(ok: boolean, status: number, json: unknown): Response {
  return {
    ok,
    status,
    json: async () => structuredClone(json),
  } as Response;
}

function defaultResponse(url: string): Response {
  if (url === "/api/diagnosis") {
    return response(true, 200, {
      status: "ok",
      checkedAt: "2026-08-07T00:00:00.000Z",
      uptimeSeconds: 120,
      build: { version: null, sha: null, builtAt: null },
      upgradedSinceLastBoot: false,
      previousVersion: null,
      instance: { auth: "no_token", accountId: null, instanceId: null },
      database: { ok: true },
      relay: { configured: false, depositUrlConfigured: false },
      channels: [],
      apps: { total: 0, failed: [], broken: [] },
    });
  }
  if (url === "/api/public-access") {
    return response(true, 200, {
      allowedApps: [],
      cloudEmailAccess: {},
    });
  }
  if (url === "/api/dashboard-access") return response(true, 200, { cloudEmailAccess: [] });
  return response(true, 200, {});
}

function renderSettings(
  path = "/settings/advanced",
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }),
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/settings/:tab" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("SettingsPage failures", () => {
  it("replaces settings content with the load error and retries the request", async () => {
    let settingsLoads = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") {
        settingsLoads += 1;
        if (settingsLoads === 1) {
          return response(false, 503, { error: "Settings service unavailable" });
        }
        return response(true, 200, {});
      }
      return defaultResponse(url);
    }) as typeof fetch);

    renderSettings();

    expect(await screen.findByText("Settings service unavailable")).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 2, name: "Features" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("heading", { level: 2, name: "Features" })).toBeTruthy();
    expect(settingsLoads).toBe(2);
  });

  it("shows the shared settings at once while they are fresh, without reading them again", async () => {
    let settingsLoads = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") settingsLoads += 1;
      return defaultResponse(url);
    }) as typeof fetch);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(["settings"], { showAiToolUsage: false });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/settings/advanced"]}>
          <Routes>
            <Route path="/settings/:tab" element={<SettingsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const toggle = await screen.findByRole("switch", { name: "Show Claude and ChatGPT usage" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(settingsLoads).toBe(0);
  });

  it("updates the Advanced usage switch with the read after a prepared link opens", async () => {
    rs.spyOn(navigator, "userAgent", "get").mockReturnValue("WebView RomeAndroid/1");
    window.history.replaceState(null, "", "/settings/general?romePrerender=1");
    prepareSettingsPrerender();
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input) === "/api/settings"
        ? response(true, 200, { showAiToolUsage: false })
        : defaultResponse(String(input)),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["settings"], { showAiToolUsage: true });
    renderSettings("/settings/advanced", client);
    const toggle = await screen.findByRole("switch", { name: "Show Claude and ChatGPT usage" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      window.dispatchEvent(new Event("rome:settings-open"));
      await client.invalidateQueries({ queryKey: ["settings"] });
    });

    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  });

  it("keeps the Favors loading and error content within the same measure", async () => {
    let release!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/favors/")) return pending;
      return defaultResponse(url);
    }) as typeof fetch);

    renderSettings("/settings/favors");
    const loading = await screen.findByText("Loading favors...");
    const measure = loading.closest('[data-slot="measure"]');
    expect(measure).not.toBeNull();
    release(response(false, 503, { error: "Favors unavailable" }));
    const error = await screen.findByText("Favors unavailable");
    expect(error.closest('[data-slot="measure"]')).toBe(measure);
  });

  it("shows a save failure toast whose retry action reissues the rejected patch", async () => {
    let putAttempts = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url === "/api/settings") {
        if (init?.method === "PUT") {
          putAttempts += 1;
          if (putAttempts === 1) {
            return response(false, 500, { error: "Save exploded" });
          }
          return response(true, 200, { success: true });
        }
        return response(true, 200, { showAiToolUsage: true });
      }
      return defaultResponse(url);
    }) as typeof fetch);

    renderSettings();
    await userEvent.click(
      await screen.findByRole("switch", { name: "Show Claude and ChatGPT usage" }),
    );

    await waitFor(() =>
      expect(rs.mocked(toast.error)).toHaveBeenCalledWith(
        "Save exploded",
        expect.objectContaining({
          action: expect.objectContaining({ label: "Retry", onClick: expect.any(Function) }),
        }),
      ),
    );

    const retry = rs.mocked(toast.error).mock.calls[0]?.[1]?.action as { onClick: () => void };
    act(() => retry.onClick());

    await waitFor(() => expect(putAttempts).toBe(2));
    expect(rs.mocked(toast.success)).toHaveBeenCalledWith("Settings saved");
  });
});

describe("Agent feedback setting", () => {
  it.each([
    undefined,
    false,
    true,
  ])("loads %s (unset defaults ON) and persists the toggle", async (stored) => {
    const patches: unknown[] = [];
    // The instance keeps what was saved: the read after a save answers it.
    let saved: Record<string, unknown> =
      stored === undefined ? {} : { "feedback.agentReportsEnabled": stored };
    rs.spyOn(globalThis, "fetch").mockImplementation((async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      if (String(input) === "/api/settings") {
        if (init?.method === "PUT") {
          const patch = JSON.parse(init.body as string);
          patches.push(patch);
          saved = { ...saved, ...patch };
          return response(true, 200, { ok: true });
        }
        return response(true, 200, saved);
      }
      return defaultResponse(String(input));
    }) as typeof fetch);
    renderSettings();
    const toggle = await screen.findByRole("switch", { name: "Allow agent reports" });
    expect(toggle.getAttribute("aria-checked")).toBe(String(stored ?? true));
    await userEvent.click(toggle);
    await waitFor(() =>
      expect(patches).toEqual([{ "feedback.agentReportsEnabled": !(stored ?? true) }]),
    );
    await waitFor(() =>
      expect(toggle.getAttribute("aria-checked")).toBe(String(!(stored ?? true))),
    );
    expect(screen.getByText(/with instance diagnostics/)).toBeTruthy();
  });
});
