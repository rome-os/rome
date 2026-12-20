// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import i18n from "@/i18n";
import SettingsPage from "./SettingsTabPage";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

function ok(json: unknown): Response {
  return { ok: true, status: 200, json: async () => structuredClone(json) } as Response;
}

function mockSettingsBackend(
  initialSettings: Record<string, unknown> = {},
  { putSettled }: { putSettled?: Promise<void> } = {},
) {
  const calls: FetchCall[] = [];
  const settings = { ...initialSettings };

  rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });

    if (url === "/api/settings") {
      if (method === "PUT") {
        await putSettled;
        Object.assign(settings, body);
        return ok({ success: true });
      }
      return ok(settings);
    }
    if (url === "/api/public-access") {
      return ok({ allowedApps: [], cloudEmailAccess: {} });
    }
    if (url === "/api/dashboard-access") {
      return ok({ cloudEmailAccess: [] });
    }
    if (url === "/api/uptime") return ok({ uptime: 120 });
    if (url === "/api/build-info") return ok({ sha: null, builtAt: null });
    if (url === "/api/diagnosis") {
      return ok({
        status: "ok",
        checkedAt: "2026-06-16T00:00:00.000Z",
        uptimeSeconds: 120,
        build: { version: null, sha: null, builtAt: null },
        upgradedSinceLastBoot: false,
        previousVersion: null,
        instance: { auth: "no_token", accountId: null, instanceId: null },
        database: { ok: true },
        relay: { configured: false, depositUrlConfigured: false },
        channels: [],
        apps: { total: 0, failed: [], broken: [] },
        resources: { memory: null, disk: null },
      });
    }
    return ok({});
  }) as typeof fetch);

  return calls;
}

function renderAdvancedSettings() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/settings/advanced"]}>
        <Routes>
          <Route path="/settings/:tab" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("SettingsPage Advanced autosave", () => {
  it("uses diagnosis as the single source for uptime and build details", async () => {
    const calls = mockSettingsBackend();
    renderAdvancedSettings();

    await waitFor(() =>
      expect(calls.filter((call) => call.url === "/api/diagnosis")).toHaveLength(1),
    );
    expect(calls.filter((call) => call.url === "/api/uptime")).toHaveLength(0);
    // System Upgrade still needs build-info, but the removed footer must not fetch it again.
    expect(calls.filter((call) => call.url === "/api/build-info")).toHaveLength(1);
  });

  it("does not render the old Session and Sentinel save buttons", async () => {
    mockSettingsBackend();
    renderAdvancedSettings();

    expect(await screen.findByRole("heading", { name: "Features" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Save$/ })).toBeNull();
  });

  it("autosaves a developer setting when changed", async () => {
    const calls = mockSettingsBackend();
    const user = userEvent.setup();
    renderAdvancedSettings();

    await user.click(await screen.findByRole("switch", { name: "Show Claude and ChatGPT usage" }));

    await waitFor(() =>
      expect(calls).toContainEqual({
        url: "/api/settings",
        method: "PUT",
        body: { showAiToolUsage: false },
      }),
    );
  });

  it("keeps Presentation mode under Features, outside Developer Settings", async () => {
    mockSettingsBackend();
    renderAdvancedSettings();

    const toggle = await screen.findByRole("switch", { name: "Mask agent identity in chat" });
    const section = toggle.closest("section");
    expect(section).not.toBeNull();
    expect(within(section as HTMLElement).getByRole("heading", { name: "Features" })).toBeTruthy();
    expect(toggle.closest("details")).toBeNull();
  });

  it("opens Model ID mappings in a side sheet from a Developer settings row marked as dangerous", async () => {
    mockSettingsBackend();
    const user = userEvent.setup();
    renderAdvancedSettings();

    const edit = await screen.findByRole("button", { name: "Edit" });
    const section = edit.closest("section");
    expect(
      within(section as HTMLElement).getByRole("heading", { name: "Developer settings" }),
    ).toBeTruthy();
    expect(within(section as HTMLElement).getByText("Danger")).toBeTruthy();
    expect(screen.queryByLabelText("Codex medium model ID")).toBeNull();

    await user.click(edit);
    const sheet = await screen.findByRole("dialog", { name: "Model ID mappings" });
    const medium = within(sheet).getByLabelText("Codex medium model ID") as HTMLInputElement;
    expect(medium.placeholder).toBe("gpt-6.2-sol");
    await user.click(within(sheet).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("offers no Edit for model ID mappings until a save settles", async () => {
    let settle = () => {};
    const putSettled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    mockSettingsBackend({}, { putSettled });
    const user = userEvent.setup();
    renderAdvancedSettings();

    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const sheet = await screen.findByRole("dialog", { name: "Model ID mappings" });
    await user.type(within(sheet).getByLabelText("Codex small model ID"), "gpt-6.1-terra");
    await user.click(within(sheet).getByRole("button", { name: "Save mappings" }));
    await user.click(within(sheet).getByRole("button", { name: "Close" }));

    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Edit" }) as HTMLButtonElement).disabled,
      ).toBe(true),
    );
    settle();
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Edit" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
  });

  it("saves trimmed, per-provider tier model mappings", async () => {
    const calls = mockSettingsBackend({
      tierModelMappings: { openai: { large: "gpt-6-astra" } },
    });
    const user = userEvent.setup();
    renderAdvancedSettings();

    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const largeModel = await screen.findByLabelText("Codex large model ID");
    expect((largeModel as HTMLInputElement).value).toBe("gpt-6-astra");
    await user.clear(largeModel);
    await user.type(largeModel, "  gpt-6-sol-2026-04-01  ");
    await user.click(screen.getByRole("button", { name: "Save mappings" }));

    await waitFor(() =>
      expect(calls).toContainEqual({
        url: "/api/settings",
        method: "PUT",
        body: { tierModelMappings: { openai: { large: "gpt-6-sol-2026-04-01" } } },
      }),
    );
  });
});
