// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { toast } from "sonner";
import i18n from "@/i18n";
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

afterEach(() => {
  cleanup();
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

function renderSettings(path = "/settings/advanced") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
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
  it("keeps a key being typed when the settings fail late, and retries the request", async () => {
    let settingsLoads = 0;
    let fail!: (value: Response) => void;
    const first = new Promise<Response>((resolve) => {
      fail = resolve;
    });
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/settings") {
        settingsLoads += 1;
        return settingsLoads === 1 ? first : response(true, 200, {});
      }
      if (url.endsWith("/app-keys")) return response(true, 200, { keys: [] });
      return defaultResponse(url);
    }) as typeof fetch);

    renderSettings();
    await userEvent.click(await screen.findByRole("button", { name: "Open App keys" }));
    await userEvent.click(await screen.findByRole("button", { name: "Add key" }));
    const name = await screen.findByLabelText("Name apps use");
    await userEvent.type(name, "shop_db_password");
    const typed = (name as HTMLInputElement).value;

    act(() => fail(response(false, 503, { error: "Settings service unavailable" })));
    // Each of the two switches the settings hold says so in its own row.
    expect(await screen.findAllByText("Settings service unavailable")).toHaveLength(2);
    expect((screen.getByLabelText("Name apps use") as HTMLInputElement).value).toBe(typed);
    expect(screen.queryByRole("switch", { name: "Allow agent reports", hidden: true })).toBeNull();

    fireEvent.click(screen.getAllByRole("button", { name: "Retry", hidden: true })[0]!);
    expect(
      await screen.findByRole("switch", { name: "Allow agent reports", hidden: true }),
    ).toBeTruthy();
    expect(screen.queryByText("Settings service unavailable")).toBeNull();
    expect((screen.getByLabelText("Name apps use") as HTMLInputElement).value).toBe(typed);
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
