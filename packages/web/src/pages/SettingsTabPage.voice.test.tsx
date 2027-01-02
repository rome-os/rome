// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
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
  localStorage.clear();
});

/** Renders Advanced over a fake backend whose voice input check gives `voiceInput`. */
function renderAdvanced(
  voiceInput: () => Response | Promise<Response>,
  options: { retry: number; seed?: unknown },
) {
  let asked = 0;
  rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/voice-input") {
      asked += 1;
      return voiceInput();
    }
    if (url === "/api/voice-conversation/mode") return Response.json({ mode: "classic" });
    if (url === "/api/voice-input/terms") return Response.json({ send: false, exists: true });
    if (url === "/api/public-access")
      return Response.json({ allowedApps: [], cloudEmailAccess: {} });
    if (url === "/api/dashboard-access") return Response.json({ cloudEmailAccess: [] });
    if (url === "/api/build-info") return Response.json({ sha: null, builtAt: null });
    if (url === "/api/diagnosis") {
      return Response.json({
        status: "ok",
        checkedAt: "2026-08-11T00:00:00.000Z",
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
    return Response.json({});
  }) as typeof fetch);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: options.retry, retryDelay: 10 } },
  });
  if (options.seed) client.setQueryData(["voice-input"], options.seed);
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings/advanced"]}>
        <Routes>
          <Route path="/settings/:tab" element={<SettingsPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { asked: () => asked };
}

describe("SettingsPage Advanced voice group", () => {
  it("shows the disabled mode selector without granting voice access", async () => {
    renderAdvanced(() => Response.json({ available: false, place: null }), { retry: 0 });
    const field = await screen.findByRole("combobox", { name: "Call mode" });
    expect((field as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText("Voice terms")).toBeNull();
  });
  it("asks again whether voice input is available rather than trusting an old answer", async () => {
    // The composer read it earlier, before the account could use voice input.
    const { asked } = renderAdvanced(() => Response.json({ available: true, place: null }), {
      retry: 0,
      seed: { available: false, place: null },
    });
    expect(await screen.findByText("Voice terms")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Voice" })).toBeTruthy();
    expect(asked()).toBe(1);
  });

  it("lets no one change a remembered voice group before it is known to be offered", async () => {
    localStorage.setItem("rome.loading-count.voice-settings", "1");
    let answer!: (value: Response) => void;
    const check = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    renderAdvanced(() => check, { retry: 0 });
    expect(await screen.findByText("Voice terms")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const group = screen.getByText("Voice terms").closest('[data-slot="form-row"]') as HTMLElement;
    for (const control of group.querySelectorAll("button")) expect(control.disabled).toBe(true);

    answer(Response.json({ available: false, place: null }));
    await waitFor(() => expect(screen.queryByText("Voice terms")).toBeNull());
  });

  it("says the check failed even when an earlier answer was that voice is not offered", async () => {
    renderAdvanced(() => Response.json({ error: "boom" }, { status: 503 }), {
      retry: 0,
      seed: { available: false, place: null },
    });
    expect(await screen.findByText("Failed to load voice input")).toBeTruthy();
  });

  it("shows one steady alert, and stops asking, when the check keeps failing", async () => {
    const { asked } = renderAdvanced(() => Response.json({ error: "boom" }, { status: 500 }), {
      retry: 1,
    });
    expect(await screen.findByText("Failed to load voice input")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(asked()).toBe(2);
    expect(screen.getByText("Failed to load voice input")).toBeTruthy();
  });
});
