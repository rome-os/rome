// @rstest-environment jsdom
import { afterEach, beforeAll, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import i18n from "@/i18n";
import SettingsTabPage from "./SettingsTabPage";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

it("marks the Team route ready only after its team request settles", async () => {
  const team = Promise.withResolvers<Response>();
  const fetch = rs
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input) =>
      String(input) === "/api/dashboard-access" ? team.promise : Response.json({}),
    );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });

  const { container } = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/settings/team"]}>
        <Routes>
          <Route path="/settings/:tab" element={<SettingsTabPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  await waitFor(() =>
    expect(fetch.mock.calls.some(([url]) => url === "/api/dashboard-access")).toBe(true),
  );
  expect(container.querySelector("[data-rome-settings-ready]")).toBeNull();

  team.resolve(Response.json({ cloudEmailAccess: [], joined: [], invites: [], guardian: null }));
  await waitFor(() =>
    expect(container.querySelector('[data-rome-settings-ready="/settings/team"]')).not.toBeNull(),
  );
});
