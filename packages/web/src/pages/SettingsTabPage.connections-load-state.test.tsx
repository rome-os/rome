// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import i18n from "@/i18n";
import type { ApiConnection } from "@/lib/connections-api";
import { kindsOf } from "@/test/kinds";
import ConnectionDetailPage from "./ConnectionDetailPage";
import SettingsPage from "./SettingsTabPage";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(async () => {
  cleanup();
  rs.restoreAllMocks();
  await i18n.changeLanguage("en");
});

function ok(json: unknown): Response {
  return new Response(JSON.stringify(json), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function failed(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockConnectionsFetch(
  loadConnections: () => Response | Promise<Response>,
): ReturnType<typeof rs.spyOn> {
  return rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/approvals") return new Response("[]", { status: 200 });
    if (url === "/api/settings") return ok({});
    if (url === "/api/connections") return loadConnections();
    return ok({});
  }) as typeof fetch);
}

const EMAIL = {
  id: null,
  state: null,
  connectionKind: "email",
  label: "Email",
  kindLabel: "Rome Email",
  grants: { inbox: "unauthorized" },
  display: {},
  setups: {},
  capabilities: {
    chat: { state: "unsupported" },
    act: { state: "unsupported" },
    watch: { state: "unsupported" },
  },
  connect: null,
};

function renderConnectionsSettings(
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  detail?: string,
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter
        initialEntries={[detail ? `/settings/connections/${detail}` : "/settings/connections"]}
      >
        <Routes>
          <Route path="/settings/:tab" element={<SettingsPage />} />
          <Route path="/settings/connections/:serviceId" element={<ConnectionDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("Settings connections request states", () => {
  it.each([
    ["grid", false],
    ["detail", false],
    ["grid", true],
    ["detail", true],
  ])("reloads the %s after disconnecting during a locale read (remounted=%s)", async (surface, remount) => {
    const github: ApiConnection = {
      ...EMAIL,
      id: "conn-github",
      state: "working",
      status: { state: "working" },
      connectionKind: "github",
      connectsThrough: "sign-in",
      label: "GitHub",
      kindLabel: "GitHub",
      grants: { user: "authorized" },
      connect: { url: "https://oauth.example/github", available: true, unavailableReason: null },
    };
    const closed: ApiConnection = {
      ...github,
      id: null,
      state: null,
      status: null,
      grants: { user: "unauthorized" },
    };
    const before = { kinds: kindsOf([github]), connections: [github] };
    const after = { kinds: kindsOf([closed]), connections: [closed] };
    const stale = Promise.withResolvers<Response>();
    const disconnect = Promise.withResolvers<void>();
    const disconnectStarted = Promise.withResolvers<void>();
    let localizedReads = 0;
    let disconnected = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/connections/conn-github" && init?.method === "DELETE") {
        disconnectStarted.resolve();
        await disconnect.promise;
        disconnected = true;
      }
      if (url === "/api/connections") {
        if (
          new Headers(init?.headers).get("Accept-Language") === "zh-CN" &&
          ++localizedReads === 1
        ) {
          return stale.promise;
        }
        return ok(disconnected ? after : before);
      }
      return ok({});
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const detail = surface === "detail" ? "github" : undefined;
    const { unmount } = renderConnectionsSettings(client, detail);
    if (surface === "grid")
      fireEvent.click(await screen.findByRole("button", { name: "Open GitHub" }));
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    if (remount) {
      const confirm = within(screen.getByRole("dialog", { name: /^Disconnect/ }));
      fireEvent.click(confirm.getByRole("button", { name: "Disconnect" }));
      await disconnectStarted.promise;
      unmount();
    }
    await act(() => i18n.changeLanguage("zh-CN"));
    if (remount) renderConnectionsSettings(client, detail);
    await waitFor(() => expect(localizedReads).toBe(1));

    if (!remount) {
      const confirm = within(screen.getByRole("dialog", { name: /^断开/ }));
      fireEvent.click(confirm.getByRole("button", { name: "断开" }));
    }
    await act(async () => disconnect.resolve());

    const key =
      surface === "detail" ? ["connection-detail", "connections"] : ["settings-connections"];
    await waitFor(() => expect(client.getQueryData([...key, "zh-CN"])).toEqual(after));
    await act(async () => stale.resolve(ok(before)));
    expect(client.getQueryData([...key, "zh-CN"])).toEqual(after);
    expect(localizedReads).toBe(2);
    expect(screen.queryByRole("button", { name: "断开" })).toBeNull();
  });

  it("shows connection row skeletons while the registry request is pending", async () => {
    mockConnectionsFetch(() => new Promise<Response>(() => {}));

    renderConnectionsSettings();

    expect(await screen.findByLabelText("Loading connections")).toBeTruthy();
  });

  it("shows a failed registry request with a retry that reloads the connections", async () => {
    let connectionLoads = 0;
    rs.spyOn(console, "error").mockImplementation(() => {});
    mockConnectionsFetch(() => {
      connectionLoads += 1;
      if (connectionLoads === 1) return failed(503, "Connections service unavailable");
      return ok({ kinds: kindsOf([EMAIL as ApiConnection]), connections: [EMAIL] });
    });

    renderConnectionsSettings();

    const alert = await screen.findByRole("alert");
    expect(within(alert).getByText("Connections service unavailable")).toBeTruthy();

    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));

    expect(await screen.findByRole("button", { name: "Connect Rome Email" })).toBeTruthy();
    expect(connectionLoads).toBe(2);
  });

  it("shows a real empty state when the registry request succeeds without connections", async () => {
    mockConnectionsFetch(() => ok({ kinds: [], connections: [] }));

    renderConnectionsSettings();

    expect(await screen.findByText("No connections available")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the last connections at once when the tab opens again, and refreshes them", async () => {
    let connectionLoads = 0;
    mockConnectionsFetch(() => {
      connectionLoads += 1;
      // The second read never answers, so only the cached list can show.
      return connectionLoads === 1
        ? ok({ kinds: kindsOf([EMAIL as ApiConnection]), connections: [EMAIL] })
        : new Promise<Response>(() => {});
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = renderConnectionsSettings(queryClient);
    await screen.findByRole("button", { name: "Connect Rome Email" });
    first.unmount();

    renderConnectionsSettings(queryClient);

    // Without the cache, the tab went back to its loading skeleton.
    expect(screen.getByRole("button", { name: "Connect Rome Email" })).toBeTruthy();
    expect(screen.queryByLabelText("Loading connections")).toBeNull();
    await waitFor(() => expect(connectionLoads).toBe(2));
  });

  it("keeps a setup opened from the grid when a background poll fails", async () => {
    rs.spyOn(console, "error").mockImplementation(() => {});
    let failPoll = false;
    const form = {
      status: "awaiting-input",
      form: { fields: [{ name: "email", label: "Account email" }] },
    };
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/connections") {
        if (failPoll) throw new DOMException("The request timed out", "TimeoutError");
        return ok({ kinds: kindsOf([EMAIL as ApiConnection]), connections: [EMAIL] });
      }
      if (url.endsWith("/start")) return ok({ cid: "cid-email", state: form, reattached: false });
      return ok(url.startsWith("/api/setups/") ? { state: form } : {});
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderConnectionsSettings(client);
    fireEvent.click(await screen.findByRole("button", { name: "Connect Rome Email" }));
    const field = await screen.findByLabelText("Account email");
    failPoll = true;
    await act(() => client.refetchQueries({ queryKey: ["settings-connections"] }));
    expect(client.getQueryState(["settings-connections", "en"])?.status).toBe("error");
    expect(screen.getByLabelText("Account email")).toBe(field);
  });

  it("keeps an account setup open when the mobile tab's locale refresh times out", async () => {
    const timeout = new AbortController();
    const translated = Promise.withResolvers<AbortSignal | null | undefined>();
    const cancel = rs.fn();
    rs.spyOn(console, "error").mockImplementation(() => {});
    rs.spyOn(navigator, "userAgent", "get").mockReturnValue("WebView RomeAndroid/1");
    rs.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const feishu: ApiConnection = {
      ...EMAIL,
      id: "conn-feishu",
      state: "working",
      status: { state: "working" },
      connectionKind: "feishu",
      connectsThrough: "setup",
      channel: "feishu",
      label: "Feishu",
      kindLabel: "Feishu",
      severalAccounts: true,
      grants: { app: "authorized" },
      capabilities: {
        chat: { state: "unlocked" },
        act: { state: "unsupported" },
        watch: { state: "unsupported" },
      },
    };
    const form = {
      status: "awaiting-input",
      form: { fields: [{ name: "token", label: "Bot token", secret: true }] },
    };
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/connections") {
        if (new Headers(init?.headers).get("Accept-Language") === "zh-CN") {
          translated.resolve(init?.signal);
          return new Promise((_, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        return ok({ kinds: kindsOf([feishu]), connections: [feishu] });
      }
      if (url.endsWith("/start")) return ok({ cid: "cid-add", state: form, reattached: false });
      if (url.endsWith("/cancel")) cancel();
      return ok(url.startsWith("/api/setups/") ? { state: form } : {});
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderConnectionsSettings(client);
    fireEvent.click(await screen.findByRole("button", { name: "Open Feishu" }));
    const add = await screen.findByRole("button", { name: "Add another account" });
    await act(() => i18n.changeLanguage("zh-CN"));
    expect(await translated.promise).toBe(timeout.signal);
    fireEvent.click(add);
    const field = await screen.findByLabelText("Bot token");
    act(() => timeout.abort(new DOMException("The request timed out", "TimeoutError")));
    await waitFor(() =>
      expect(client.getQueryState(["settings-connections", "zh-CN"])?.status).toBe("error"),
    );
    expect(screen.getByLabelText("Bot token")).toBe(field);
    expect(screen.queryByText("The request timed out")).toBeNull();
    expect(cancel).not.toHaveBeenCalled();
  });
});
