// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as React from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { Toaster } from "@/components/ui/sonner";
import i18n from "@/i18n";
import { AuthGate } from "@/shell/AuthGate";
import AppFullPage from "./AppFullPage";

// The real host imports the app's bundle; the page under test only places it.
// Like the real one, it mounts the app again when the bundle or its
// stylesheet list changes, and records each mount.
const host = rs.hoisted(() => ({ mounts: [] as string[] }));
rs.mock("@/components/rome-app-host", () => ({
  RomeAppHost: ({ entryUrl, styleUrls }: { entryUrl: string; styleUrls: string[] }) => {
    React.useEffect(() => {
      host.mounts.push(entryUrl);
    }, [entryUrl, styleUrls]);
    return React.createElement("div", { "data-testid": "app-host" });
  },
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
/** When set, the manifests the guardian's app answers, one per read; the last repeats. */
let guardianManifests: ReturnType<typeof guardianManifest>[] | null = null;

/** The guardian's private app, with web bundle `bundle` at `version`. */
function guardianManifest(bundle: string, version: string) {
  const assetBase = `/app-assets/notes/${bundle}`;
  return {
    ...manifestFor(false),
    entryUrl: `${assetBase}/index.js`,
    styleUrls: [`${assetBase}/index.css`],
    accessMode: "private",
    visitorChat: false,
    bootstrap: {
      ...manifestFor(false).bootstrap,
      version,
      assetBase,
      caller: { kind: "guardian", userId: "guardian" },
    },
  };
}

beforeEach(() => {
  calls = [];
  host.mounts = [];
  guardianManifests = null;
  rs.stubGlobal(
    "fetch",
    rs.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url.split("?")[0]}`);
      if (url.startsWith("/api/apps/notes/manifest")) {
        if (guardianManifests) {
          const next =
            guardianManifests.length > 1 ? guardianManifests.shift() : guardianManifests[0];
          return Response.json(next);
        }
        return Response.json(manifestFor(member));
      }
      if (url === "/api/health") return Response.json({ status: "ok" });
      if (url === "/api/bootstrap") return Response.json({ phase: "ready" });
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

/** A link within the app, as the app's own navigation moves. */
function Go({ to }: { to: string }) {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate(to)}>
      Go
    </button>
  );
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
      <Toaster />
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

  it.each([
    ["a member", true],
    ["a visitor", false],
  ])("shows %s the app alone in the iOS app", async (_who, signedInMember) => {
    member = signedInMember;
    const agent = rs
      .spyOn(navigator, "userAgent", "get")
      .mockReturnValue("Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148 RomeiOS/1.0.0");
    try {
      renderAt("/full/apps/notes?chat");
      await screen.findByTestId("app-host");

      expect(screen.queryByRole("button", { name: "Chat with Notes" })).toBeNull();
      expect(where()).not.toContain("/chat/concierge-app-1");
      expect(calls).not.toContain("POST /api/concierge/chats");
      expect(calls.some((call) => call.includes("/api/visitor-chat/"))).toBe(false);
    } finally {
      agent.mockRestore();
    }
  });

  it("gives a visitor the visitor chat, which `?chat` opens", async () => {
    member = false;
    renderAt("/full/apps/notes");
    await userEvent.click(await screen.findByRole("button", { name: "Chat with Notes" }));

    await waitFor(() => expect(where()).toContain("/full/apps/notes?chat"));
    expect(calls).not.toContain("POST /api/concierge/chats");
  });
});

describe("opening an app's page", () => {
  function renderGated(path: string) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route
              path="/full/apps/:appId/*"
              element={
                <AuthGate>
                  <AppFullPage />
                </AuthGate>
              }
            />
          </Routes>
          <Go to="/full/apps/notes/b" />
          <Back />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }
  const manifestReads = () =>
    calls.filter((call) => call === "GET /api/apps/notes/manifest").length;

  it("asks for the app's manifest once, sharing AuthGate's read", async () => {
    guardianManifests = [guardianManifest("aaa", "1.0.0")];
    renderGated("/full/apps/notes/trips");

    await waitFor(() => expect(host.mounts).toHaveLength(1));
    expect(manifestReads()).toBe(1);
  });

  it("shares the read for a route with an encoded slash", async () => {
    guardianManifests = [guardianManifest("aaa", "1.0.0")];
    renderGated("/full/apps/notes/a%2Fb");

    await waitFor(() => expect(host.mounts).toHaveLength(1));
    expect(manifestReads()).toBe(1);
  });

  it("says the app failed to load when its manifest is not JSON", async () => {
    rs.stubGlobal(
      "fetch",
      rs.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/health") return Response.json({ status: "ok" });
        if (url === "/api/bootstrap") return Response.json({ phase: "ready" });
        return new Response("<!doctype html>", { status: 200 });
      }),
    );
    renderGated("/full/apps/notes");

    expect(await screen.findByText("Failed to load app")).toBeTruthy();
  });

  it("keeps the app mounted as Back and Forward move between its routes", async () => {
    guardianManifests = [guardianManifest("aaa", "1.0.0")];
    renderGated("/full/apps/notes/a");
    await waitFor(() => expect(host.mounts).toHaveLength(1));

    await userEvent.click(screen.getByRole("button", { name: "Go" }));
    await waitFor(() => expect(manifestReads()).toBe(2));
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(manifestReads()).toBe(3));

    // Let the reads settle before checking the app was never mounted again.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(host.mounts).toHaveLength(1);
  });
});

describe("an app's page in a chat's side panel", () => {
  // The page in a frame: its parent is the window of the chat beside it.
  let tab: Window;
  beforeEach(() => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    tab = frame.contentWindow!;
    Object.defineProperty(window, "parent", { value: tab, configurable: true });
    Object.defineProperty(window, "top", { value: tab, configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(window, "parent", { value: window, configurable: true });
    Object.defineProperty(window, "top", { value: window, configurable: true });
  });

  /** The tab says the app changed, as AppWidget does on a catalog change. */
  function appChanged(source: Window = tab) {
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "rome:app-changed" },
          origin: window.location.origin,
          source,
        }),
      );
    });
  }
  const manifestReads = () =>
    calls.filter((call) => call === "GET /api/apps/notes/manifest").length;

  it("reloads the app and says its version when its web bundle changed", async () => {
    guardianManifests = [guardianManifest("aaa", "1.0.0"), guardianManifest("bbb", "1.1.0")];
    renderAt("/full/apps/notes");
    await waitFor(() => expect(host.mounts).toHaveLength(1));

    appChanged();

    expect(await screen.findByText("Updated to v1.1.0")).toBeTruthy();
    expect(host.mounts).toEqual([
      "/app-assets/notes/aaa/index.js",
      "/app-assets/notes/bbb/index.js",
    ]);
  });

  it("leaves the app as it is when only its backend changed", async () => {
    guardianManifests = [guardianManifest("aaa", "1.0.0"), guardianManifest("aaa", "1.0.1")];
    renderAt("/full/apps/notes");
    await waitFor(() => expect(host.mounts).toHaveLength(1));

    appChanged();

    await waitFor(() => expect(manifestReads()).toBe(2));
    // Let the second read settle before checking nothing was mounted again.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(host.mounts).toHaveLength(1);
    expect(screen.queryByText(/Updated to/)).toBeNull();
  });

  it("does not read the manifest again for a message from another window", async () => {
    guardianManifests = [guardianManifest("aaa", "1.0.0"), guardianManifest("bbb", "1.1.0")];
    renderAt("/full/apps/notes");
    await waitFor(() => expect(host.mounts).toHaveLength(1));

    appChanged(window);

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(manifestReads()).toBe(1);
    expect(host.mounts).toHaveLength(1);
  });
});
