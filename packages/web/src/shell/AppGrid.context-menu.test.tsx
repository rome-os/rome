// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import i18n from "@/i18n";
import { AppGrid, STORAGE_KEY } from "./AppGrid";

const apps = [
  {
    id: "recipe-box",
    displayName: "Recipe Box",
    status: "active",
    hasFrontend: true,
    href: "/apps/recipe-box",
    iconUrl: null,
    projectPath: "recipe-box" as string | null,
  },
];

const fetchMock = rs.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = String(input);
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
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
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

function renderSidebar(initialPath = "/apps") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

it("opens a pinned app beside a new chat in its source folder from another page", async () => {
  const user = userEvent.setup();
  renderSidebar("/projects");

  fireEvent.contextMenu(await findPinnedAppLink());
  await user.click(await screen.findByRole("menuitem", { name: "Chat with app" }));

  expect(screen.getByTestId("location").textContent).toBe(
    JSON.stringify({
      pathname: "/chat",
      search: "",
      state: { widgets: [{ type: "app", appId: "recipe-box" }], projectPath: "recipe-box" },
    }),
  );
});

it("starts an unsent new chat in the app's source folder", async () => {
  const user = userEvent.setup();
  renderSidebar("/chat");

  fireEvent.contextMenu(await findPinnedAppLink());
  await user.click(await screen.findByRole("menuitem", { name: "Chat with app" }));

  expect(screen.getByTestId("location").textContent).toBe(
    JSON.stringify({
      pathname: "/chat",
      search: "",
      state: { widgets: [{ type: "app", appId: "recipe-box" }], projectPath: "recipe-box" },
    }),
  );
});

it("leaves the folder to the chat for an app without a source folder", async () => {
  apps[0].projectPath = null;
  localStorage.setItem("rome-sidebar-apps", JSON.stringify(apps));
  const user = userEvent.setup();
  renderSidebar("/projects");

  fireEvent.contextMenu(await findPinnedAppLink());
  await user.click(await screen.findByRole("menuitem", { name: "Chat with app" }));

  expect(screen.getByTestId("location").textContent).toBe(
    JSON.stringify({
      pathname: "/chat",
      search: "",
      state: { widgets: [{ type: "app", appId: "recipe-box" }] },
    }),
  );
});

it("keeps the active chat and its folder when chatting with a pinned app", async () => {
  const user = userEvent.setup();
  renderSidebar("/chat/session-1?hideSidebar=1");

  fireEvent.contextMenu(await findPinnedAppLink());
  await user.click(await screen.findByRole("menuitem", { name: "Chat with app" }));

  expect(screen.getByTestId("location").textContent).toBe(
    JSON.stringify({
      pathname: "/chat/session-1",
      search: "?hideSidebar=1",
      state: { widgets: [{ type: "app", appId: "recipe-box" }] },
    }),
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
      "/api/settings",
      expect.objectContaining({
        method: "PUT",
        body: expect.stringContaining('"sidebarPins"'),
      }),
    );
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
