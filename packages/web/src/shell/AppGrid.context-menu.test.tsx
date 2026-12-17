// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import i18n from "@/i18n";
import { CONCIERGE_CHATS_QUERY_KEY } from "@/hooks/use-concierge";
import { AppGrid, STORAGE_KEY } from "./AppGrid";

/** The catalog stream's handler, as the sidebar registers it. */
const catalog = rs.hoisted(() => ({ onChange: null as null | (() => void) }));
rs.mock("@/hooks/use-app-catalog-events", () => ({
  useAppCatalogChanges: (_enabled: boolean, onChange: () => void) => {
    catalog.onChange = onChange;
  },
}));

const apps = [
  {
    id: "recipe-box",
    displayName: "Recipe Box",
    status: "active",
    hasFrontend: true,
    href: "/apps/recipe-box",
    iconUrl: null,
    projectPath: "recipe-box" as string | null,
    isInLauncher: true,
  },
];

let conciergeChats: Array<Record<string, unknown>> = [];
/** `sidebarPins` in the stored settings; left out when undefined. */
let storedPins: unknown;
/** What each POST to `/api/concierge/chats` asked for. */
const opened: unknown[] = [];

const fetchMock = rs.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  if (url === "/api/concierge/chats" && init?.method === "POST") {
    opened.push(JSON.parse(String(init.body)));
    return Response.json({
      id: "concierge-app-1",
      name: "Recipe Box",
      main: false,
      appId: "recipe-box",
      appMain: true,
      unread: 0,
    });
  }
  if (url === "/api/concierge/chats?includeChannelChats=1") {
    return new Response(JSON.stringify({ chats: conciergeChats }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url === "/api/apps") {
    return new Response(JSON.stringify({ apps }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url === "/api/apps/updates") {
    return new Response(JSON.stringify({ upgradable: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url === "/api/settings" && (!init?.method || init.method === "GET")) {
    // Chat and Agent, so the Chat pin opens /chat on a device with no mode.
    return new Response(
      JSON.stringify({ chatListLayout: "chat_and_agent", sidebarPins: storedPins }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
  if (url.startsWith("/api/sidebar/pins/")) {
    return Response.json({ pins: [] });
  }
  if (url === "/api/settings" && init?.method === "PUT") {
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(null, { status: 404 });
});

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {JSON.stringify({
        pathname: location.pathname,
        search: location.search,
        state: location.state,
      })}
    </output>
  );
}

function renderSidebar(
  initialPath = "/apps",
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialPath]}>
        <AppGrid />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function findPinnedAppLink(): Promise<HTMLAnchorElement> {
  let link: HTMLAnchorElement | null = null;
  await waitFor(() => {
    link = document.querySelector('a[href="/apps/recipe-box"]');
    expect(link).toBeTruthy();
  });
  return link as HTMLAnchorElement;
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  conciergeChats = [];
  storedPins = undefined;
  fetchMock.mockClear();
  rs.stubGlobal("fetch", fetchMock);
  localStorage.setItem("rome-sidebar-apps", JSON.stringify(apps));
  localStorage.setItem(STORAGE_KEY, JSON.stringify([{ type: "app", id: "recipe-box" }]));
});

afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
  localStorage.clear();
  delete window.rome;
  apps[0].projectPath = "recipe-box";
});

describe("pinned app context menu in the rail", () => {
  it("offers new-tab, chat-with-app, details, and unpin actions", async () => {
    renderSidebar();

    fireEvent.contextMenu(await findPinnedAppLink());

    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Open in new tab", "Chat with app", "View details", "Unpin from sidebar"]);
  });
});

it("opens a pinned app in a new tab, since a plain click already opens it here", async () => {
  renderSidebar();

  fireEvent.contextMenu(await findPinnedAppLink());

  const item = await screen.findByRole("menuitem", { name: "Open in new tab" });
  expect(item.getAttribute("href")).toBe("/apps/recipe-box");
  expect(item.getAttribute("target")).toBe("_blank");
});

it("keeps a plain Open on a touch device, where the mobile app's WebView has no tabs to open", async () => {
  // Same query `useCoarsePointer` asks; every other query keeps jsdom's answer
  // of "no match", so nothing else about the layout changes.
  rs.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(hover: none) and (pointer: coarse)",
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  renderSidebar();

  fireEvent.contextMenu(await findPinnedAppLink());

  const item = await screen.findByRole("menuitem", { name: "Open" });
  expect(item.getAttribute("href")).toBe("/apps/recipe-box");
  expect(item.getAttribute("target")).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Open in new tab" })).toBeNull();
});

it("keeps a plain Open in the Mac app, where a new tab lands in a browser with no Rome session", async () => {
  window.rome = {};
  renderSidebar();

  fireEvent.contextMenu(await findPinnedAppLink());

  const item = await screen.findByRole("menuitem", { name: "Open" });
  expect(item.getAttribute("href")).toBe("/apps/recipe-box");
  expect(item.getAttribute("target")).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Open in new tab" })).toBeNull();
});

describe("Add to Desktop", () => {
  it("is offered in a Mac app that can put apps on the Desktop, and adds this app", async () => {
    const addToDesktop = rs.fn(async () => ({ path: "/Users/me/Desktop/Recipe Box.app" }));
    window.rome = { apps: { addToDesktop } };
    const user = userEvent.setup();
    renderSidebar();

    fireEvent.contextMenu(await findPinnedAppLink());
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Open", "Chat with app", "View details", "Add to Desktop", "Unpin from sidebar"]);

    await user.click(within(menu).getByRole("menuitem", { name: "Add to Desktop" }));
    expect(addToDesktop).toHaveBeenCalledWith("recipe-box");
  });

  it("is not offered by a Mac app without it", async () => {
    window.rome = {};
    renderSidebar();

    fireEvent.contextMenu(await findPinnedAppLink());

    await screen.findByRole("menu");
    expect(screen.queryByRole("menuitem", { name: "Add to Desktop" })).toBeNull();
  });
});

it("opens a pinned app's app main chat, wherever it is used from, beside the app", async () => {
  opened.length = 0;
  const user = userEvent.setup();
  renderSidebar("/chat/session-1?hideSidebar=1");

  fireEvent.contextMenu(await findPinnedAppLink());
  await user.click(await screen.findByRole("menuitem", { name: "Chat with app" }));

  await waitFor(() =>
    expect(screen.getByTestId("location").textContent).toBe(
      JSON.stringify({
        pathname: "/chat/concierge-app-1",
        search: "",
        state: { widgets: [{ type: "app", appId: "recipe-box" }] },
      }),
    ),
  );
  // The server makes it on this first open, or answers the one there is.
  expect(opened).toEqual([{ appId: "recipe-box", main: true }]);
});

it("reads the chat lists again when an app is installed or uninstalled", async () => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(CONCIERGE_CHATS_QUERY_KEY, []);
  renderSidebar("/apps", queryClient);
  await findPinnedAppLink();
  expect(queryClient.getQueryState(CONCIERGE_CHATS_QUERY_KEY)?.isInvalidated).toBe(false);
  // The chat lists leave out an uninstalled app's chats, so they follow the catalog.
  catalog.onChange?.();
  await waitFor(() =>
    expect(queryClient.getQueryState(CONCIERGE_CHATS_QUERY_KEY)?.isInvalidated).toBe(true),
  );
});

it("opens a pinned app's details page from its context menu", async () => {
  const user = userEvent.setup();
  renderSidebar();

  fireEvent.contextMenu(await findPinnedAppLink());
  await user.click(await screen.findByRole("menuitem", { name: "View details" }));

  expect(JSON.parse(screen.getByTestId("location").textContent ?? "{}").pathname).toBe(
    "/app-details/recipe-box",
  );
});

it("unpins the app from its context menu", async () => {
  const user = userEvent.setup();
  renderSidebar();

  fireEvent.contextMenu(await findPinnedAppLink());
  await user.click(await screen.findByRole("menuitem", { name: "Unpin from sidebar" }));

  expect(document.querySelector('a[href="/apps/recipe-box"]')).toBeNull();
  expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]")).not.toContainEqual({
    type: "app",
    id: "recipe-box",
  });
  await waitFor(() => {
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/sidebar/pins/app/recipe-box",
      expect.objectContaining({ method: "DELETE" }),
    );
  });
});

it("drops an app pin when the stored pins hold none, as after the last app is unpinned", async () => {
  storedPins = [];
  renderSidebar();

  await waitFor(() => {
    expect(document.querySelector('a[href="/apps/recipe-box"]')).toBeNull();
  });
});

describe("pinned built-in page context menu", () => {
  beforeEach(() => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        { type: "builtin", id: "routines" },
        { type: "app", id: "recipe-box" },
      ]),
    );
  });

  async function findBuiltinLink(href: string): Promise<HTMLAnchorElement> {
    let link: HTMLAnchorElement | null = null;
    await waitFor(() => {
      link = document.querySelector(`nav a[href="${href}"]`);
      expect(link).toBeTruthy();
    });
    return link as HTMLAnchorElement;
  }

  it("offers new-tab and unpin, like an app tile", async () => {
    renderSidebar();

    fireEvent.contextMenu(await findBuiltinLink("/routines"));

    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Open in new tab", "Unpin from sidebar"]);
    expect(
      within(menu).getByRole("menuitem", { name: "Open in new tab" }).getAttribute("href"),
    ).toBe("/routines");
  });

  it("unpins the page from its context menu and keeps the app pin", async () => {
    const user = userEvent.setup();
    renderSidebar();

    fireEvent.contextMenu(await findBuiltinLink("/routines"));
    await user.click(await screen.findByRole("menuitem", { name: "Unpin from sidebar" }));

    expect(document.querySelector('nav a[href="/routines"]')).toBeNull();
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    expect(stored).not.toContainEqual({ type: "builtin", id: "routines" });
    expect(stored).toContainEqual({ type: "app", id: "recipe-box" });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sidebar/pins/builtin/routines",
        expect.objectContaining({ method: "DELETE" }),
      );
    });
  });

  it("unpins a page together with the pin saved under the id it replaced", async () => {
    const user = userEvent.setup();
    storedPins = [{ type: "builtin", id: "sessions" }];
    renderSidebar();

    fireEvent.contextMenu(await findBuiltinLink("/sessions"));
    await user.click(await screen.findByRole("menuitem", { name: "Unpin from sidebar" }));

    await waitFor(() => {
      for (const id of ["activity", "sessions"]) {
        expect(fetchMock).toHaveBeenCalledWith(
          `/api/sidebar/pins/builtin/${id}`,
          expect.objectContaining({ method: "DELETE" }),
        );
      }
    });
  });

  it.each([
    ["Chat", "/chat"],
    ["Projects", "/projects"],
  ])("offers no unpin on the required %s pin", async (_name, href) => {
    renderSidebar("/memory");

    fireEvent.contextMenu(await findBuiltinLink(href));

    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Open in new tab"]);
  });

  it("opens no menu on a required pin where there are no tabs, since Open would only repeat a click", async () => {
    window.rome = {};
    renderSidebar("/projects");

    fireEvent.contextMenu(await findBuiltinLink("/chat"));

    // A menu that would open does so synchronously on the contextmenu event.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("rail search", () => {
  it("leads the rail, ahead of Apps, and opens search", async () => {
    const onSearch = rs.fn();
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/apps"]}>
          <AppGrid onSearch={onSearch} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const search = screen.getByRole("button", { name: "Search pages, apps, and chats" });
    const apps = document.querySelector('nav a[href="/apps"]') as Element;
    expect(Boolean(search.compareDocumentPosition(apps) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(
      true,
    );

    await user.click(search);
    expect(onSearch).toHaveBeenCalledOnce();
  });

  it("shows no tooltip on the collapsed rail's search icon", async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/apps"]}>
          <AppGrid onSearch={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const search = screen.getByRole("button", { name: "Search pages, apps, and chats" });
    expect(search.getAttribute("data-state")).toBeNull();
    await user.hover(search);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
