// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import i18n from "@/i18n";
import AppFullPage from "./AppFullPage";

// The real host imports the app's bundle; the page under test only places it.
rs.mock("@/components/rome-app-host", () => ({
  RomeAppHost: () => React.createElement("div", { "data-testid": "app-host" }),
}));
rs.mock("@/hooks/use-theme", () => ({
  useTheme: () => ({ resolved: "light", theme: "ember" }),
}));

beforeAll(async () => {
  await i18n.changeLanguage("en");
  // jsdom has no matchMedia: a wide screen with a mouse.
  window.matchMedia ??= ((query: string) => ({
    matches: query.includes("min-width"),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

/** A shared app with visitor chat on, as the manifest answers `caller`. */
function manifestFor(member: boolean) {
  return {
    appId: "notes",
    appName: "Notes",
    entryUrl: "/app-assets/notes/1/index.js",
    styleUrls: [],
    accessMode: "public",
    callerAccessAllowed: true,
    dashboardAccessAllowed: member,
    visitorChat: true,
    iconUrl: null,
    bootstrap: {
      appId: "notes",
      version: "1.0.0",
      routeBase: "/full/apps/notes",
      routePath: "",
      apiBase: "/api/apps/notes",
      assetBase: "/app-assets/notes/1",
      shell: { theme: "light", themeName: "ember", mode: "full" },
      caller: { kind: "visitor", accountId: "acct-mo", email: "mo@example.com" },
    },
  };
}

let member = true;
let calls: string[];

beforeEach(() => {
  calls = [];
  rs.stubGlobal(
    "fetch",
    rs.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url.split("?")[0]}`);
      if (url.startsWith("/api/apps/notes/manifest")) return Response.json(manifestFor(member));
      if (url === "/api/concierge/chats" && init?.method === "POST") {
        return Response.json({
          id: "concierge-app-1",
          name: "Notes",
          main: false,
          appId: "notes",
          appMain: true,
          unread: 0,
        });
      }
      return Response.json({}, { status: 404 });
    }),
  );
});

afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
});

function Where() {
  const location = useLocation();
  return <div data-testid="where">{location.pathname + location.search}</div>;
}

/** The browser's Back button. */
function Back() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate(-1)}>
      Back
    </button>
  );
}

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/full/apps/:appId/*" element={<AppFullPage />} />
          <Route path="/chat/*" element={<Where />} />
        </Routes>
        <Where />
        <Back />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const where = () => screen.getAllByTestId("where").map((node) => node.textContent);

describe("a shared app's page", () => {
  it("gives a member the chat button, which opens their own app main chat", async () => {
    member = true;
    renderAt("/full/apps/notes");
    await userEvent.click(await screen.findByRole("button", { name: "Chat with Notes" }));

    await waitFor(() => expect(where()).toContain("/chat/concierge-app-1"));
    expect(calls).toContain("POST /api/concierge/chats");
    expect(calls.some((call) => call.includes("/api/visitor-chat/"))).toBe(false);
  });

  it("opens a member's own app main chat when they come back signed in to `?chat`", async () => {
    member = true;
    renderAt("/full/apps/notes?chat");

    await waitFor(() => expect(where()).toContain("/chat/concierge-app-1"));
    expect(calls.filter((call) => call === "POST /api/concierge/chats")).toHaveLength(1);
    expect(calls.some((call) => call.includes("/api/visitor-chat/"))).toBe(false);
  });

  it("lands on the app, not the chat again, when the member goes Back from it", async () => {
    member = true;
    renderAt("/full/apps/notes?chat");
    await waitFor(() => expect(where()).toContain("/chat/concierge-app-1"));

    await userEvent.click(screen.getByRole("button", { name: "Back" }));

    await waitFor(() => expect(where()).toContain("/full/apps/notes"));
    expect(await screen.findByRole("button", { name: "Chat with Notes" })).toBeTruthy();
    expect(where()).not.toContain("/chat/concierge-app-1");
    expect(calls.filter((call) => call === "POST /api/concierge/chats")).toHaveLength(1);
  });

  it("gives a visitor the visitor chat, which `?chat` opens", async () => {
    member = false;
    renderAt("/full/apps/notes");
    await userEvent.click(await screen.findByRole("button", { name: "Chat with Notes" }));

    await waitFor(() => expect(where()).toContain("/full/apps/notes?chat"));
    expect(calls).not.toContain("POST /api/concierge/chats");
  });
});
