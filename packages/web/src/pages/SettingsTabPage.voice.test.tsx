// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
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

describe("SettingsPage Advanced voice group", () => {
  it("asks again whether voice input is available rather than trusting an old answer", async () => {
    let asked = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/voice-input") {
        asked += 1;
        return Response.json({ available: true, place: null });
      }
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
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The composer read it earlier, before the account could use voice input.
    client.setQueryData(["voice-input"], { available: false, place: null });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/settings/advanced"]}>
          <Routes>
            <Route path="/settings/:tab" element={<SettingsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Voice terms")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Voice" })).toBeTruthy();
    expect(asked).toBe(1);
  });
});
