// @rstest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import i18n from "@/i18n";
import type { Routine } from "@/lib/routine-language";
import RoutineDetailPage from "./RoutineDetailPage";

const summary: Routine = {
  id: "r-1",
  name: "Daily work summary",
  enabled: true,
  trigger: {
    type: "schedule",
    tzid: "America/Los_Angeles",
    tzMode: "floating",
    localTime: "12:25",
    rrule: "FREQ=DAILY",
  },
  actionName: "system:summon",
  args: { agentName: "core:main", prompt: "Summarize the last 24 hours.", maxTurns: 3 },
  createdAt: "2026-11-01T00:00:00Z",
  lastFiredAt: null,
  nextRunAt: null,
};

const deviceId = "6f0c2b1e-phone";
const onDevice: Routine = {
  ...summary,
  actionName: "device:calendar_create_event",
  account: deviceId,
  args: { title: "Focus time" },
};

let routine = summary;

// The page reads the routine list and its runs through these hooks; stub them
// so it renders from fixture data alone.
rs.mock("@/hooks/use-routines", () => ({
  useRoutines: () => ({
    routines: [routine],
    isLoading: false,
    isFetching: false,
    isFetchedAfterMount: true,
  }),
  useRoutineRuns: () => ({ runs: [], isLoading: false, error: null }),
  useRoutineRunTrace: () => ({ trace: null, isLoading: false, error: null }),
}));

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
  routine = summary;
});

function renderPage() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={["/routines/r-1"]}>
        <Routes>
          <Route path="/routines/:id" element={<RoutineDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** The value beside a label under "What it runs". */
const valueOf = (label: string) => screen.getByText(label).nextElementSibling?.textContent;

const devicesAnswer = (answer: () => Response) =>
  rs.stubGlobal(
    "fetch",
    rs.fn(async (url: string) => {
      if (url !== "/api/devices/list") throw new Error(`unexpected request: ${url}`);
      return answer();
    }),
  );

describe("RoutineDetailPage", () => {
  it("shows what the routine runs: the action and each argument", () => {
    renderPage();

    expect(screen.getByRole("heading", { name: "What it runs" })).toBeTruthy();
    expect(screen.getByText("system:summon")).toBeTruthy();
    expect(screen.getByText("Agent name")).toBeTruthy();
    expect(screen.getByText("core:main")).toBeTruthy();
    expect(screen.getByText("Prompt")).toBeTruthy();
    expect(screen.getByText("Summarize the last 24 hours.")).toBeTruthy();
    // Non-string arguments render as JSON.
    expect(screen.getByText("Max turns")).toBeTruthy();
    expect(screen.getByText("3")).toBeTruthy();
  });

  it("names the device a routine runs on, and shows no account", async () => {
    routine = onDevice;
    devicesAnswer(() =>
      Response.json({
        devices: [
          { id: "other", name: "Old phone", platform: "ios" },
          { id: deviceId, name: "Fan's iPhone", platform: "ios" },
        ],
      }),
    );
    renderPage();

    await waitFor(() => expect(valueOf("Device")).toBe("Fan's iPhone"));
    expect(screen.queryByText("Account")).toBeNull();
    expect(screen.queryByText(deviceId)).toBeNull();
  });

  it.each([
    ["was removed", () => Response.json({ devices: [] })],
    ["can't be read", () => Response.json({ error: "unavailable" }, { status: 503 })],
  ])("shows the device's id when it %s", async (_case, answer) => {
    routine = onDevice;
    devicesAnswer(answer);
    renderPage();
    await waitFor(() => expect(valueOf("Device")).toBe(deviceId));
  });

  it("shows the account a connected service's routine runs on", () => {
    routine = {
      ...summary,
      actionName: "gmail:send",
      service: "gmail",
      account: "ann@example.com",
    };
    renderPage();
    expect(valueOf("Account")).toBe("ann@example.com");
  });
});

describe("a routine whose event cannot reach Rome", () => {
  it("says which connection to put right, and links to Connections", () => {
    routine = { ...summary, broken: { service: "GitHub", state: "broken" } };
    renderPage();
    expect(screen.getByRole("alert").textContent).toContain("GitHub needs reconnecting.");
    expect(screen.getByRole("link", { name: "Open Connections" }).getAttribute("href")).toBe(
      "/settings/connections",
    );
  });

  it("gives the service's own words when it is not the connection", () => {
    routine = { ...summary, broken: { reason: "GitHub refused: Not Found." } };
    renderPage();
    expect(screen.getByRole("alert").textContent).toContain("GitHub refused: Not Found.");
    expect(screen.queryByRole("link", { name: "Open Connections" })).toBeNull();
  });
});
