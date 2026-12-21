// @rstest-environment jsdom
import { KIND_LABELS } from "@/test/kind-labels";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import i18n from "@/i18n";
import ConnectionDetailPage from "@/pages/ConnectionDetailPage";
import SettingsDialog from "@/pages/SettingsDialog";
import type { ApiConnection, GrantDisplay, GrantState } from "@/lib/connections-api";
import { stateOfGrants, statusOfState } from "@/test/connection-state";
import { kindsOf } from "@/test/kinds";

/** A later account's channel id, opaque as core mints it. */
const SECOND_FEISHU = "c7d1a0e2-5b3f-4e8a-9c61-2f0b7d4e8a13";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(async () => {
  cleanup();
  rs.restoreAllMocks();
  await i18n.changeLanguage("en");
});

function connection(
  overrides: Partial<ApiConnection> & Pick<ApiConnection, "connectionKind">,
): ApiConnection {
  return {
    id: `conn-${overrides.connectionKind}`,
    connectsThrough: "setup",
    label: overrides.connectionKind,
    kindLabel: KIND_LABELS[overrides.connectionKind] ?? overrides.connectionKind,
    state: overrides.id === null ? null : stateOfGrants(overrides.grants ?? {}),
    status: statusOfState(overrides.id === null ? null : stateOfGrants(overrides.grants ?? {})),
    grants: {},
    display: {},
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    channel: null,
    agent: null,
    ...overrides,
  };
}

function oauth(
  service: "github" | "google",
  state: GrantState = "unauthorized",
  display: GrantDisplay | null = null,
): ApiConnection {
  return connection({
    connectionKind: service,
    connectsThrough: "sign-in",
    grants: { user: state },
    display: { user: display },
    connect: { url: `https://oauth/${service}`, available: true, unavailableReason: null },
  });
}

/** Mirrors the old minimal channel-status fold: telegram + whatsapp offered but
 *  unconnected. */
function minimalConnections(): ApiConnection[] {
  return [
    connection({ connectionKind: "telegram", grants: { bot: "unauthorized" } }),
    connection({ connectionKind: "whatsapp", grants: { session: "unauthorized" } }),
  ];
}

function mockApi(connections: ApiConnection[] = minimalConnections()) {
  rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url === "/api/connections") {
      return new Response(JSON.stringify({ kinds: kindsOf(connections), connections }), {
        status: 200,
      });
    }
    if (url.startsWith("/api/chat-settings?")) {
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }
    // Ceremony cards self-fetch their transient status; minimal ok JSON is
    // enough when the ceremony state isn't the assertion target.
    return new Response("{}", { status: 200 });
  });
}

/** Records the location the page renders at, so redirect tests can assert navigation. */
function LocationCapture({ onLocation }: { onLocation: (path: string) => void }) {
  const location = useLocation();
  onLocation(location.pathname);
  return null;
}

function renderDetail(serviceId: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const locations: string[] = [];

  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[`/settings/connections/${serviceId}`]}>
        <Routes>
          <Route path="/settings/connections/:serviceId" element={<ConnectionDetailPage />} />
          <Route
            path="/settings/connections"
            element={<LocationCapture onLocation={(p) => locations.push(p)} />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  return { locations };
}

describe("ConnectionDetailPage — unknown serviceId redirects", () => {
  it("navigates back to the list when the serviceId has no matching connection", async () => {
    mockApi();
    const { locations } = renderDetail("not-a-real-service");

    await waitFor(() => {
      expect(locations).toContain("/settings/connections");
    });
  });

  it("redirects the retired telegram-user route to the guardian's own Telegram account", async () => {
    mockApi([
      ...minimalConnections(),
      connection({ connectionKind: "telegram_user", grants: { session: "authorized" } }),
    ]);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const locations: string[] = [];

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/settings/connections/telegram-user"]}>
          <Routes>
            <Route path="/settings/connections/:serviceId" element={<ConnectionDetailPage />} />
            <Route
              path="/settings/connections/telegram_user"
              element={<LocationCapture onLocation={(p) => locations.push(p)} />}
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(locations).toContain("/settings/connections/telegram_user");
    });
  });
});

it("opens an account's old channel route at its kind", async () => {
  mockApi([
    connection({ connectionKind: "telegram", grants: { bot: "authorized" }, channel: "chan-7" }),
  ]);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const locations: string[] = [];

  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/settings/connections/chan-7"]}>
        <Routes>
          <Route path="/settings/connections/:serviceId" element={<ConnectionDetailPage />} />
          <Route
            path="/settings/connections/telegram"
            element={<LocationCapture onLocation={(p) => locations.push(p)} />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  await waitFor(() => {
    expect(locations).toContain("/settings/connections/telegram");
  });
});

it("resolves the native GitHub request to the GitHub App and keeps the query", async () => {
  mockApi([
    oauth("github"),
    connection({
      connectionKind: "github_app",
      connectsThrough: "sign-in",
      id: null,
      grants: { user: "unauthorized" },
      connect: { url: "https://oauth/github_app", available: true, unavailableReason: null },
    }),
  ]);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const locations: string[] = [];

  const { container } = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter
        initialEntries={[
          {
            pathname: "/settings/connections/github",
            search: "?installed=1",
            state: { settingsNavigationId: "native-request" },
          },
        ]}
      >
        <Routes>
          <Route
            path="/settings/connections/:serviceId"
            element={
              <>
                <LocationCapture onLocation={(p) => locations.push(p)} />
                <ConnectionDetailPage />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByRole("button", { name: "Advanced" })).toBeTruthy();
  expect(locations.at(-1)).toBe("/settings/connections/github_app");
  expect(
    container.querySelector("[data-rome-settings-ready]")?.getAttribute("data-rome-settings-ready"),
  ).toBe("/settings/connections/github_app?installed=1");
  expect(
    container
      .querySelector("[data-rome-settings-ready]")
      ?.getAttribute("data-rome-settings-navigation-id"),
  ).toBe("native-request");
});

it("offers Retry in the native Settings page after a stalled connection read", async () => {
  const timeout = new AbortController();
  rs.spyOn(navigator, "userAgent", "get").mockReturnValue("WebView RomeAndroid/1");
  rs.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  const requested = Promise.withResolvers<AbortSignal | null | undefined>();
  rs.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    if (input !== "/api/connections") return Promise.resolve(Response.json({}));
    requested.resolve(init?.signal);
    return new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  });

  renderDetail("github_app");
  expect(await requested.promise).toBe(timeout.signal);
  act(() => timeout.abort(new DOMException("The request timed out", "TimeoutError")));
  expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy();
  expect(
    document.querySelector('[data-rome-settings-ready="/settings/connections/github_app"]'),
  ).not.toBeNull();
});

it("opens an own Discord bot at its own route", async () => {
  mockApi([
    connection({ connectionKind: "discord_app", id: null, grants: { bot: "unauthorized" } }),
    connection({
      connectionKind: "discord",
      id: "b1",
      channel: "discord",
      grants: { bot: "authorized" },
      display: { bot: { displayName: "Mochi", handle: null, email: null, avatarUrl: null } },
    }),
  ]);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const locations: string[] = [];

  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/settings/connections/discord"]}>
        <Routes>
          <Route
            path="/settings/connections/:serviceId"
            element={
              <>
                <LocationCapture onLocation={(p) => locations.push(p)} />
                <ConnectionDetailPage />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(await screen.findByText("Mochi")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Link Discord" })).toBeNull();
  expect(locations.at(-1)).toBe("/settings/connections/discord");
});

describe("ConnectionDetailPage — load failure", () => {
  it("stays on the detail route and retries the connections request", async () => {
    let connectionRequests = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/connections") {
        connectionRequests += 1;
        if (connectionRequests === 1) {
          return new Response("", { status: 503 });
        }
        const connections = [...minimalConnections(), oauth("github")];
        return new Response(JSON.stringify({ kinds: kindsOf(connections), connections }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 200 });
    });

    const { locations } = renderDetail("github");

    expect((await screen.findByRole("alert")).textContent).toContain("Failed to load connections.");
    expect(locations).not.toContain("/settings/connections");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("button", { name: "Connect GitHub" })).toBeTruthy();
    expect(connectionRequests).toBe(2);
  });
});

describe("ConnectionDetailPage — Escape inside Settings", () => {
  /** The page as Settings shows it, recording where the guardian ends up. */
  function renderInSettings(serviceId: string) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const closed = rs.fn();
    let at = "";
    function Where() {
      at = useLocation().pathname;
      return null;
    }
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[`/settings/connections/${serviceId}`]}>
          <Where />
          <SettingsDialog onClose={closed}>
            <Routes>
              <Route path="/settings/connections/:serviceId" element={<ConnectionDetailPage />} />
              <Route path="/settings/connections" element={<p>Grid</p>} />
            </Routes>
          </SettingsDialog>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return { closed, at: () => at };
  }

  it("goes back to the list while the connection is still loading", () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>(() => {}));
    const { closed, at } = renderInSettings("github");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(at()).toBe("/settings/connections");
    expect(closed).not.toHaveBeenCalled();
  });

  it("goes back to the list after the connection failed to load", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
      String(input) === "/api/connections"
        ? new Response("", { status: 503 })
        : new Response("{}", { status: 200 }),
    );
    const { closed, at } = renderInSettings("github");
    await screen.findByRole("alert");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(at()).toBe("/settings/connections");
    expect(closed).not.toHaveBeenCalled();
  });
});

describe("ConnectionDetailPage — OAuth service (github)", () => {
  it("renders the Connect button when github is not connected", async () => {
    mockApi([...minimalConnections(), oauth("github", "unauthorized")]);
    renderDetail("github");

    expect(await screen.findByText("Connect")).toBeTruthy();
  });

  it("renders the outcome bullets for github incl. the watch bullet", async () => {
    mockApi([...minimalConnections(), oauth("github", "authorized")]);
    renderDetail("github");

    // github has the work bullet and the allowlisted watch bullet.
    expect(
      await screen.findByText(
        "Work with your repositories, issues, pull requests, and project boards as you",
      ),
    ).toBeTruthy();
    expect(screen.getByText("React when something happens in your repositories")).toBeTruthy();
  });

  it("renders Reconnect + Disconnect when the grant is granted", async () => {
    mockApi([...minimalConnections(), oauth("github", "authorized")]);
    renderDetail("github");

    expect(await screen.findByRole("button", { name: "Reconnect GitHub" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy();
  });

  it("reports a failed refresh after disconnecting while keeping the detail open", async () => {
    const connections = [...minimalConnections(), oauth("github", "authorized")];
    let disconnected = false;
    let failRefresh = true;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/connections/conn-github" && init?.method === "DELETE") disconnected = true;
      if (url === "/api/connections") {
        if (disconnected && failRefresh) return Response.json({}, { status: 503 });
        const list = disconnected ? [...minimalConnections(), oauth("github")] : connections;
        return Response.json({ kinds: kindsOf(list), connections: list });
      }
      return Response.json({});
    });
    const error = rs.spyOn(toast, "error");
    renderDetail("github");

    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    const confirmation = await screen.findByRole("dialog", { name: /^Disconnect/ });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Disconnect" }));

    await waitFor(() =>
      expect(error).toHaveBeenCalledWith("Failed to load connections.", {
        action: { label: "Retry", onClick: expect.any(Function) },
      }),
    );
    expect(screen.getByRole("button", { name: "Reconnect GitHub" })).toBeTruthy();
    failRefresh = false;
    const retry = error.mock.calls[0]?.[1]?.action as { onClick: () => void };
    await act(async () => retry.onClick());
    expect(await screen.findByRole("button", { name: "Connect GitHub" })).toBeTruthy();
  });
});

describe("ConnectionDetailPage — enablement bullets", () => {
  it("google: the outcome bullet phrased for the service", async () => {
    mockApi([...minimalConnections(), oauth("google", "authorized")]);
    renderDetail("google");

    expect(
      await screen.findByText(
        "Send new mail and replies, with Cc, Bcc and attachments, only after you approve each exact message",
      ),
    ).toBeTruthy();
  });
});

describe("ConnectionDetailPage — several accounts", () => {
  function feishu(overrides: Partial<ApiConnection> = {}): ApiConnection {
    return connection({
      connectionKind: "feishu",
      severalAccounts: true,
      channel: "feishu",
      grants: { app: "authorized" },
      capabilities: {
        chat: { state: "unlocked" },
        act: { state: "unsupported" },
        watch: { state: "unsupported" },
      },
      ...overrides,
    });
  }

  const secondFeishu = () =>
    feishu({
      id: "conn-feishu-2",
      channel: SECOND_FEISHU,
      display: {
        app: { displayName: "Sales Bot", handle: null, email: null, avatarUrl: null },
      },
    });

  function renderWithLocation(initial: string) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const locations: string[] = [];
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[initial]}>
          <Routes>
            <Route
              path="/settings/connections/:serviceId"
              element={
                <>
                  <ConnectionDetailPage />
                  <LocationCapture onLocation={(p) => locations.push(p)} />
                </>
              }
            />
            <Route
              path="/settings/connections"
              element={<LocationCapture onLocation={(p) => locations.push(p)} />}
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return { locations, queryClient };
  }

  it("opens the second account, by its old channel route, at its id", async () => {
    mockApi([feishu(), secondFeishu()]);
    renderDetail(SECOND_FEISHU);

    expect(await screen.findByText("Feishu · Sales Bot")).toBeTruthy();
  });

  it("lists the kind's accounts at the kind's route", async () => {
    mockApi([feishu(), secondFeishu()]);
    renderDetail("feishu");

    const title = await screen.findByRole("heading", { level: 2, name: "Feishu" });
    expect(title.textContent).toBe("Feishu");
  });

  /** The setup start for a new account, answered as connected at once. */
  const connectedSetup = (connectionId: string) => ({
    cid: "cid-new",
    state: { status: "done", grant: { connectionId } },
    reattached: false,
  });

  it("connects another account, then navigates to its route", async () => {
    const accounts = [feishu()];
    const starts: unknown[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/start") && init?.method === "POST") {
        starts.push({ url, body: JSON.parse(String(init.body)) });
        accounts.push(secondFeishu());
        return new Response(JSON.stringify(connectedSetup("conn-feishu-2")), { status: 200 });
      }
      if (url === "/api/connections") {
        return new Response(JSON.stringify({ kinds: kindsOf(accounts), connections: accounts }), {
          status: 200,
        });
      }
      if (url === "/api/agents") {
        return new Response(JSON.stringify({ agents: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    const { locations } = renderWithLocation("/settings/connections/feishu");

    fireEvent.click(await screen.findByRole("button", { name: "Add another account" }));

    await waitFor(() => {
      expect(locations).toContain("/settings/connections/conn-feishu-2");
    });
    expect(starts).toEqual([
      {
        url: "/api/connections/feishu/start",
        body: { returnOrigin: window.location.origin },
      },
    ]);
    expect(await screen.findByText("Feishu · Sales Bot")).toBeTruthy();
  });

  it.each([
    "background poll",
    "locale refresh",
  ])("keeps an account setup open when a mobile %s times out", async (refresh) => {
    const timeout = new AbortController();
    const pollStarted = Promise.withResolvers<AbortSignal | null | undefined>();
    const cancel = rs.fn();
    let stall = false;
    rs.spyOn(navigator, "userAgent", "get").mockReturnValue("WebView RomeAndroid/1");
    rs.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const accounts = [feishu()];
    const form = {
      status: "awaiting-input",
      form: { fields: [{ name: "token", label: "Bot token", secret: true }] },
    };
    rs.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/connections") {
        if (stall) {
          pollStarted.resolve(init?.signal);
          return new Promise((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        return Promise.resolve(Response.json({ kinds: kindsOf(accounts), connections: accounts }));
      }
      if (url.endsWith("/start")) {
        return Promise.resolve(Response.json({ cid: "cid-add", state: form, reattached: false }));
      }
      if (url.endsWith("/cancel")) cancel();
      return Promise.resolve(Response.json({ state: form }));
    });
    const { queryClient } = renderWithLocation("/settings/connections/feishu");
    fireEvent.click(await screen.findByRole("button", { name: "Add another account" }));
    const field = await screen.findByLabelText("Bot token");
    stall = true;
    const queryKey = ["connection-detail", "connections"];
    if (refresh === "locale refresh") await act(() => i18n.changeLanguage("zh-CN"));
    const poll =
      refresh === "background poll" ? queryClient.refetchQueries({ queryKey }) : undefined;
    expect(await pollStarted.promise).toBe(timeout.signal);
    await act(async () => {
      timeout.abort(new DOMException("The request timed out", "TimeoutError"));
      await poll;
    });
    const language = refresh === "locale refresh" ? "zh-CN" : "en";
    await waitFor(() =>
      expect(queryClient.getQueryState([...queryKey, language])?.status).toBe("error"),
    );
    expect(screen.getByLabelText("Bot token")).toBe(field);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("stays on the account when the refetched list lacks the new one", async () => {
    let started = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/start") && init?.method === "POST") {
        started = true;
        return new Response(JSON.stringify(connectedSetup("conn-feishu-2")), { status: 200 });
      }
      if (url === "/api/connections") {
        const connections = [feishu()];
        return new Response(JSON.stringify({ kinds: kindsOf(connections), connections }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 200 });
    });
    const { locations } = renderWithLocation("/settings/connections/feishu");

    fireEvent.click(await screen.findByRole("button", { name: "Add another account" }));

    await waitFor(() => {
      expect(started).toBe(true);
      expect(screen.getByRole("button", { name: "Add another account" })).toBeTruthy();
    });
    expect(locations).not.toContain("/settings/connections/conn-feishu-2");
    expect(locations).not.toContain("/settings/connections");
  });
});

describe("ConnectionDetailPage — Shopify install return", () => {
  function shopify(): ApiConnection {
    return connection({
      connectionKind: "shopify",
      connectsThrough: "sign-in",
      grants: { store: "unauthorized" },
      display: { store: null },
      connect: {
        url: "https://admin.shopify.com/oauth/install?client_id=c7248430857716e104a01db512ed40ed",
        available: true,
        unavailableReason: null,
      },
    });
  }

  it("offers to connect the store Shopify installed the app on", async () => {
    mockApi([shopify()]);
    renderDetail("shopify?shop=acme.myshopify.com");

    const link = await screen.findByRole("link", { name: "Connect acme.myshopify.com" });
    expect(link.getAttribute("href")).toBe("/api/oauth/shopify/start?shop=acme.myshopify.com");
  });

  it("ignores a value that is not a myshopify.com store", async () => {
    mockApi([shopify()]);
    renderDetail(`shopify?shop=${encodeURIComponent("evil.example.com")}`);

    await screen.findByRole("heading", { name: "Shopify" });
    expect(screen.queryByText(/Finish connecting/)).toBeNull();
    expect(screen.queryByRole("link", { name: /evil\.example\.com/ })).toBeNull();
  });
});

describe("ConnectionDetailPage — chat rules", () => {
  const chatting = (chatRules: ApiConnection["chatRules"]) =>
    connection({
      connectionKind: "discord",
      id: "discord-1",
      channel: "discord",
      grants: { bot: "authorized" },
      capabilities: {
        chat: { state: "unlocked" },
        act: { state: "unsupported" },
        watch: { state: "unsupported" },
      },
      chatRules,
    });

  it("lists the connection's chat rules on its page", async () => {
    mockApi([chatting(["enabled", "activation.mode", "session.reset"])]);
    renderDetail("discord");
    expect(await screen.findByRole("heading", { name: "Chat rules" })).toBeTruthy();
    await waitFor(() =>
      expect(
        (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.some(
          ([request]) =>
            String(request).startsWith("/api/chat-settings?") &&
            String(request).includes("connectionId=discord-1"),
        ),
      ).toBe(true),
    );
  });

  it("shows no chat rules where the kind offers none, as an official app", async () => {
    mockApi([chatting([])]);
    renderDetail("discord");
    expect(await screen.findByRole("button", { name: "Disconnect" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Chat rules" })).toBeNull();
  });
});
