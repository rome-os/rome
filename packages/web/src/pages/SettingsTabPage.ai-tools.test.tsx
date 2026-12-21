// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render as renderView,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import i18n from "@/i18n";
import { AiToolsPanel } from "@/components/ai-tools-panel";
import { readAiToolsStatus, useAiToolsAccountChanges } from "@/hooks/use-ai-tools-status";
import { useHostNavigation } from "@/hooks/use-host-navigation";
import { useSettingsBackdrop } from "@/hooks/use-settings-backdrop";
import { prepareSettingsPrerender } from "@/lib/settings-prerender";

rs.mock("@/components/terminal-modal", () => ({
  default: ({ onClose }: { onClose: (authenticated: boolean) => void }) => (
    <button type="button" onClick={() => onClose(true)}>
      Complete Claude login
    </button>
  ),
}));

function AiToolsAccountChanges() {
  useAiToolsAccountChanges();
  return null;
}

function HostNavigation() {
  useHostNavigation();
  return null;
}

function NativeSettingsLogin() {
  const { hash } = useLocation();
  const { settingsOpen } = useSettingsBackdrop();
  return settingsOpen ? <AiToolsPanel /> : <output aria-label="Native close signal">{hash}</output>;
}

function render(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    ...renderView(
      <QueryClientProvider client={client}>
        <AiToolsAccountChanges />
        {ui}
      </QueryClientProvider>,
    ),
    client,
  };
}

function renderGeneralWithConnections() {
  return render(
    <MemoryRouter initialEntries={["/settings/general"]}>
      <HostNavigation />
      <Routes>
        <Route
          path="/settings/general"
          element={
            <>
              <AiToolsPanel showUsage />
              <Link to="/settings/connections">Connections</Link>
            </>
          }
        />
        <Route path="/settings/connections" element={<Link to="/settings/general">General</Link>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

const originalLocation = window.location.href;

afterEach(() => {
  cleanup();
  rs.useRealTimers();
  window.dispatchEvent(new Event("rome:settings-open"));
  window.history.replaceState(null, "", originalLocation);
  delete document.documentElement.dataset.romeSettingsPrerender;
  delete document.documentElement.dataset.romeSettingsPrerenderRouting;
  rs.restoreAllMocks();
});

function ok(json: unknown): Response {
  return { ok: true, status: 200, json: async () => structuredClone(json) } as Response;
}

function preparePhoneSettings() {
  rs.spyOn(navigator, "userAgent", "get").mockReturnValue("WebView RomeAndroid/1");
  window.history.replaceState(null, "", "/settings/general?romePrerender=1");
  prepareSettingsPrerender();
}

it.each([
  "pending device code",
  "active device code",
  "browser",
])("cancels %s ChatGPT login before acknowledging native Settings close", async (mode) => {
  rs.spyOn(navigator, "userAgent", "get").mockReturnValue("WebView RomeAndroid/1 RomeSettings/1");
  const browser = mode === "browser";
  const login = `/api/ai-tools/codex/${browser ? "login" : "device-login"}`;
  const started = Promise.withResolvers<Response>();
  const fetch = rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url === `${login}/start`) return started.promise;
    if (url === "/api/ai-tools/status") {
      return ok({
        claude: { loggedIn: false },
        codex: { loggedIn: false },
        anthropicCompatible: null,
      });
    }
    return ok({ defaultProvider: null });
  });
  render(
    <MemoryRouter initialEntries={["/settings/general"]}>
      <NativeSettingsLogin />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole("button", { name: browser ? "Browser" : "Device code" }));
  if (browser) {
    const next = await screen.findByRole("button", { name: "I've logged in" });
    await waitFor(() => expect((next as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(next);
  }
  await waitFor(() => expect(fetch).toHaveBeenCalledWith(`${login}/start`, { method: "POST" }));
  if (mode !== "pending device code") {
    await act(async () => started.resolve(ok({ started: true, userCode: "TEST-CODE" })));
  }

  act(() => window.dispatchEvent(new Event("rome:host-close-settings")));
  expect(fetch).toHaveBeenCalledWith(`${login}/cancel`, { method: "POST", keepalive: true });
  if (browser) {
    expect(fetch).toHaveBeenCalledWith("/api/desktop/close-auth-tabs", {
      method: "POST",
      keepalive: true,
    });
  }
  expect(screen.getByLabelText("Native close signal").textContent).toBe("#rome-close-settings");
  if (mode === "pending device code") await act(async () => started.resolve(ok({})));
});

describe("AI Tools refresh", () => {
  it.each([
    "failed",
    "complete",
    "unread",
  ])("opens prepared General when startup status is %s", async (warmStatus) => {
    preparePhoneSettings();
    let reads = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "/api/ai-tools/default") return ok({ defaultProvider: null });
      if (String(input) !== "/api/ai-tools/status") return ok({});
      reads += 1;
      if (reads === 1 && warmStatus === "failed") return new Response(null, { status: 503 });
      if (reads === 1 && warmStatus === "unread") {
        return ok({ claude: { loggedIn: false }, codex: { quotaExhausted: false } });
      }
      return ok({ claude: { loggedIn: false }, codex: { loggedIn: true, authMode: "chatgpt" } });
    });
    render(<AiToolsPanel />);
    if (warmStatus === "complete") await screen.findByText("Connected");
    else await screen.findAllByText("Not connected");
    expect(reads).toBe(1);

    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(reads).toBe(warmStatus === "complete" ? 1 : 2);
  });

  it("retries unread startup status after opening a prepared Connections link", async () => {
    preparePhoneSettings();
    let reads = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) !== "/api/ai-tools/status") return ok({ defaultProvider: null });
      return ok({
        claude: { loggedIn: false },
        codex: ++reads === 1 ? { quotaExhausted: false } : { loggedIn: true },
        anthropicCompatible: null,
      });
    });
    renderGeneralWithConnections();
    await screen.findAllByText("Not connected");
    act(() => {
      window.dispatchEvent(
        new CustomEvent("rome:host-navigate", {
          detail: { path: "/settings/connections", settingsNavigationId: "connections" },
        }),
      );
    });
    const general = screen.getByRole("link", { name: "General" });
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    expect(reads).toBe(1);

    fireEvent.click(general);
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(reads).toBe(2);
  });

  it("keeps a manual refresh after a warm failure and updates the logout decision", async () => {
    preparePhoneSettings();
    const warm = Promise.withResolvers<Response>();
    const manual = Promise.withResolvers<Response>();
    const staleDecision = Promise.withResolvers<Response>();
    const before = {
      provider: "anthropic",
      signedIn: { anthropic: true, openai: false, rome_credits: false },
      followingChats: 1,
    };
    const after = { ...before, signedIn: { ...before.signedIn, openai: true } };
    let statusReads = 0;
    let staleSignal: AbortSignal | null | undefined;
    let opened = false;
    let refreshed = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ++statusReads === 1 ? warm.promise : ok({});
      }
      if (url === "/api/ai-tools/refresh") return manual.promise;
      if (url === "/api/ai-tools/default") {
        if (refreshed) return ok({ defaultProvider: after });
        if (!opened) return ok({ defaultProvider: before });
        staleSignal = init?.signal;
        return staleDecision.promise;
      }
      return ok({});
    });
    const { client } = render(<AiToolsPanel />);
    await waitFor(() => expect(client.getQueryData(["ai-tools", "default"])).toEqual(before));
    opened = true;
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    await waitFor(() => expect(staleSignal?.aborted).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    await act(async () => warm.resolve(new Response(null, { status: 503 })));
    expect(statusReads).toBe(1);
    refreshed = true;
    await act(async () =>
      manual.resolve(ok({ claude: { loggedIn: true }, codex: { loggedIn: true } })),
    );
    await waitFor(() => expect(staleSignal?.aborted).toBe(true));
    await act(async () => staleDecision.resolve(ok({ defaultProvider: before })));

    const [logout] = await screen.findAllByRole("button", { name: "Log out" });
    fireEvent.click(logout);
    const dialog = within(screen.getByRole("dialog", { name: "Log out of Claude?" }));
    expect(await dialog.findByRole("checkbox", { name: "Move existing chats too" })).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Log out" }).hasAttribute("disabled")).toBe(false);
  });

  it.each([
    false,
    true,
  ])("updates open prepared General after native logout with a failed refresh=%s", async (failed) => {
    preparePhoneSettings();
    const logout = Promise.withResolvers<void>();
    let loggedIn = true;
    let statusReads = 0;
    const completed = logout.promise.then(() => {
      loggedIn = false;
      window.dispatchEvent(new Event("rome:ai-tools-changed"));
    });
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) !== "/api/ai-tools/status") return ok({});
      statusReads += 1;
      if (failed && statusReads === 2) return new Response(null, { status: 503 });
      return ok({ codex: { loggedIn, authMode: "chatgpt" } });
    });
    render(<AiToolsPanel />);
    await screen.findByText("Connected");
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    expect(statusReads).toBe(1);

    await act(async () => {
      logout.resolve();
      await completed;
    });

    if (failed) {
      expect(screen.getByRole("alert").textContent).toBe(
        "Could not refresh AI tools. Please try again.",
      );
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    }
    expect(screen.queryByText("Connected")).toBeNull();
    expect(statusReads).toBe(failed ? 3 : 2);
  });

  it("shows the post-logout status even if the next manual refresh fails", async () => {
    preparePhoneSettings();
    const status = Promise.withResolvers<Response>();
    let nativeLogout = false;
    const manual = rs.fn(() => new Response(null, { status: 503 }));
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "/api/ai-tools/refresh") return manual();
      if (String(input) === "/api/ai-tools/default") return ok({ defaultProvider: null });
      if (String(input) !== "/api/ai-tools/status") return ok({});
      return nativeLogout ? status.promise : ok({ codex: { loggedIn: true, authMode: "chatgpt" } });
    });
    render(<AiToolsPanel />);
    await screen.findByText("Connected");
    act(() => window.dispatchEvent(new Event("rome:settings-open")));

    nativeLogout = true;
    act(() => window.dispatchEvent(new Event("rome:ai-tools-changed")));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not refresh AI tools. Please try again.",
    );
    expect(manual).toHaveBeenCalledTimes(1);
    await act(async () => status.resolve(ok({ codex: { loggedIn: false } })));
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("refreshes the default-provider decision after saving a key while the status read is pending", async () => {
    const staleDecision = Promise.withResolvers<Response>();
    const postSaveStatus = Promise.withResolvers<Response>();
    const configured = { provider: "minimax", providerName: "MiniMax", hasApiKey: true };
    const before = {
      provider: null,
      signedIn: { anthropic: false, openai: false, rome_credits: false },
      followingChats: 0,
    };
    const after = {
      ...before,
      provider: "anthropic",
      signedIn: { ...before.signedIn, anthropic: true },
    };
    let saved = false;
    let staleSignal: AbortSignal | null | undefined;
    const fetchMock = rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      switch (String(input)) {
        case "/api/ai-tools/default":
          if (saved) return ok({ defaultProvider: after });
          staleSignal = init?.signal;
          return staleDecision.promise;
        case "/api/ai-tools/status":
          if (saved) return postSaveStatus.promise;
          return ok({ claude: { loggedIn: false }, anthropicCompatible: null });
        case "/api/ai-tools/anthropic-compatible-providers":
          return ok({ providers: [{ id: "minimax", name: "MiniMax", kind: "preset" }] });
        case "/api/ai-tools/anthropic-compatible-credentials":
          saved = true;
          return ok({ configured });
        default:
          return ok({});
      }
    });
    const { client } = render(<AiToolsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "API key" }));
    const editor = within(await screen.findByRole("dialog", { name: "Other API providers" }));
    await editor.findByText("MiniMax");
    await userEvent.type(editor.getByLabelText("API key"), "fixture-key");
    await userEvent.click(editor.getByRole("button", { name: "Save key" }));

    await waitFor(() => expect(client.getQueryData(["ai-tools", "default"])).toEqual(after));
    expect(staleSignal?.aborted).toBe(true);
    await act(async () => {
      staleDecision.resolve(ok({ defaultProvider: before }));
      postSaveStatus.resolve(new Response(null, { status: 503 }));
    });
    expect(client.getQueryData(["ai-tools", "default"])).toEqual(after);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/ai-tools/default")).toHaveLength(2);
  });

  it("waits for manual Refresh before enabling Retry after a native account change", async () => {
    const manual = Promise.withResolvers<Response>();
    let statusReads = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/refresh") return manual.promise;
      if (url === "/api/ai-tools/status") {
        return ++statusReads === 1
          ? ok({ codex: { loggedIn: true } })
          : new Response(null, { status: 503 });
      }
      return ok({ defaultProvider: null });
    });
    render(<AiToolsPanel />);
    await screen.findByText("Connected");
    act(() => window.dispatchEvent(new Event("rome:ai-tools-changed")));
    const retry = await screen.findByRole("button", { name: "Retry" });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(retry.hasAttribute("disabled")).toBe(true);
    await userEvent.click(retry);
    expect(statusReads).toBe(2);

    await act(async () =>
      manual.resolve(ok({ claude: { loggedIn: false }, codex: { loggedIn: false } })),
    );
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("preserves manual Refresh when the periodic status read comes due", async () => {
    rs.useFakeTimers({ shouldAdvanceTime: true });
    const manual = Promise.withResolvers<Response>();
    let reads = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/refresh") return manual.promise;
      if (url === "/api/ai-tools/status") {
        return ++reads === 1
          ? ok({
              claude: { loggedIn: false },
              codex: { loggedIn: false },
              anthropicCompatible: null,
            })
          : new Response(null, { status: 503 });
      }
      return ok({ defaultProvider: null });
    });
    render(<AiToolsPanel />);
    await screen.findAllByText("Not connected");
    await act(async () => rs.advanceTimersByTimeAsync(30 * 60 * 1000 - 1000));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await act(async () => rs.advanceTimersByTimeAsync(1000));
    expect(reads).toBe(1);

    await act(async () =>
      manual.resolve(ok({ claude: { loggedIn: false }, codex: { loggedIn: true } })),
    );
    expect(screen.getByText("Connected")).toBeTruthy();
  });

  it.each([
    false,
    true,
  ])("discards a manual refresh that answers after native logout with General unmounted=%s", async (leaves) => {
    preparePhoneSettings();
    const connected = {
      claude: { loggedIn: false },
      codex: { loggedIn: true, authMode: "chatgpt" },
    };
    const signedOut = { claude: { loggedIn: false }, codex: { loggedIn: false } };
    const refresh = Promise.withResolvers<Response>();
    let loggedIn = true;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "/api/ai-tools/refresh") return refresh.promise;
      if (String(input) === "/api/ai-tools/status") return ok(loggedIn ? connected : signedOut);
      return ok({});
    });
    const { client } = render(
      <MemoryRouter initialEntries={["/settings/general"]}>
        <Routes>
          <Route
            path="/settings/general"
            element={
              <>
                <AiToolsPanel />
                <Link to="/settings/connections">Connections</Link>
              </>
            }
          />
          <Route
            path="/settings/connections"
            element={<Link to="/settings/general">General</Link>}
          />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText("Connected");
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(screen.getByRole("button", { name: "Refreshing…" })).toBeTruthy();
    if (leaves) fireEvent.click(screen.getByRole("link", { name: "Connections" }));

    loggedIn = false;
    act(() => window.dispatchEvent(new Event("rome:ai-tools-changed")));
    if (!leaves) await waitFor(() => expect(screen.queryByText("Connected")).toBeNull());
    await act(async () => refresh.resolve(ok(connected)));
    if (leaves) fireEvent.click(screen.getByRole("link", { name: "General" }));

    expect(await readAiToolsStatus(client, { fresh: false })).toEqual(signedOut);
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it.each([
    true,
    false,
  ])("reads provider details only on editor entry with manual retry=%s", async (retry) => {
    preparePhoneSettings();
    let providerReads = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({
          claude: { loggedIn: false },
          codex: { loggedIn: false },
          anthropicCompatible: null,
        });
      }
      if (url !== "/api/ai-tools/anthropic-compatible-providers") return ok({});
      if (++providerReads === 1 && retry) return new Response(null, { status: 503 });
      return ok({
        providers: [
          { id: "minimax", name: "MiniMax", kind: "preset", baseUrl: "https://provider.example" },
        ],
        configured: null,
      });
    });
    render(<AiToolsPanel />);
    const button = await screen.findByRole("button", { name: "API key" });
    await screen.findAllByText("Not connected");
    expect(providerReads).toBe(0);
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    expect(providerReads).toBe(0);

    await userEvent.click(button);
    const dialog = within(await screen.findByRole("dialog", { name: "Other API providers" }));
    if (retry) await userEvent.click(await dialog.findByRole("button", { name: "Retry" }));

    expect(await dialog.findByText("MiniMax")).toBeTruthy();
    expect(dialog.queryByRole("alert")).toBeNull();
    await userEvent.type(dialog.getByLabelText("API key"), "fixture-key");
    expect(dialog.getByRole("button", { name: "Save key" }).hasAttribute("disabled")).toBe(false);
    expect(providerReads).toBe(retry ? 2 : 1);
  });

  it("falls back to a provider summary only once General is visible", async () => {
    preparePhoneSettings();
    let providerReads = 0;
    const env = { ANTHROPIC_BASE_URL: "https://provider.example" };
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: true, authMethod: "stored-compatible" } });
      }
      if (url === "/api/ai-tools/default") return ok({ defaultProvider: null });
      if (url !== "/api/ai-tools/anthropic-compatible-providers") return ok({});
      providerReads += 1;
      return ok({
        providers: [{ id: "custom", name: "Custom", kind: "custom" }],
        configured: { provider: "custom", providerName: "Custom", hasApiKey: true, env },
      });
    });
    render(<AiToolsPanel />);
    await screen.findByText("API key active");
    expect(providerReads).toBe(0);
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    const change = await screen.findByRole("button", { name: "Change" });
    expect(providerReads).toBe(1);
    await userEvent.click(change);

    const editor = await screen.findByRole("textbox", { name: "Custom environment JSON" });
    await waitFor(() => expect(JSON.parse((editor as HTMLTextAreaElement).value)).toEqual({ env }));
    expect(providerReads).toBe(2);
  });

  it("loads the current custom environment when Refresh reports a newer configuration", async () => {
    preparePhoneSettings();
    const before = {
      provider: "custom",
      providerName: "Custom",
      hasApiKey: true,
      updatedAt: "2026-07-16T00:00:00.000Z",
    };
    const after = { ...before, updatedAt: "2026-07-16T00:01:00.000Z" };
    const providers = [{ id: "custom", name: "Custom", kind: "custom" }];
    const afterEnv = { ANTHROPIC_BASE_URL: "https://new.example" };
    const latestProvider = Promise.withResolvers<Response>();
    const refresh = Promise.withResolvers<Response>();
    let providerReads = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        providerReads += 1;
        return latestProvider.promise;
      }
      if (url === "/api/ai-tools/status") {
        return ok({
          claude: { loggedIn: true, authMethod: "stored-compatible" },
          anthropicCompatible: before,
        });
      }
      if (url === "/api/ai-tools/refresh") {
        return refresh.promise;
      }
      if (url === "/api/ai-tools/anthropic-compatible-credentials") {
        return new Response(JSON.stringify({ error: "Could not remove the key" }), { status: 503 });
      }
      return ok({ defaultProvider: null });
    });
    render(<AiToolsPanel />);
    const change = await screen.findByRole("button", { name: "Change" });
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(change.hasAttribute("disabled")).toBe(true);
    await userEvent.click(change);
    expect(screen.queryByRole("dialog", { name: "Other API providers" })).toBeNull();
    await act(async () =>
      refresh.resolve(
        ok({
          claude: { loggedIn: true, authMethod: "stored-compatible", anthropicCompatible: after },
          codex: { loggedIn: false },
        }),
      ),
    );
    await screen.findByRole("button", { name: "Refresh" });
    expect(providerReads).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const removeDialog = within(await screen.findByRole("dialog", { name: /^Remove .* API key/ }));
    const confirmRemove = removeDialog.getByRole("button", { name: "Remove" });
    await waitFor(() => expect(confirmRemove.hasAttribute("disabled")).toBe(false));
    fireEvent.click(confirmRemove);
    expect((await removeDialog.findByRole("alert")).textContent).toBe("Could not remove the key");
    expect(screen.queryByRole("dialog", { name: "Other API providers" })).toBeNull();
    fireEvent.click(removeDialog.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(providerReads).toBe(1);
    const selector = screen.getByRole("combobox", { name: "Provider" });
    expect(selector.hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Save key" }).hasAttribute("disabled")).toBe(true);
    await userEvent.click(selector);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Custom environment JSON" })).toBeNull();

    await act(async () =>
      latestProvider.resolve(ok({ providers, configured: { ...after, env: afterEnv } })),
    );
    const editor = await screen.findByRole("textbox", { name: "Custom environment JSON" });
    expect(JSON.parse((editor as HTMLTextAreaElement).value)).toEqual({ env: afterEnv });
    expect(selector.hasAttribute("disabled")).toBe(false);
  });

  it.each([
    "provider details",
    "manual refresh",
  ])("allows retry after %s stalls", async (action) => {
    const configured = { provider: "minimax", providerName: "MiniMax", hasApiKey: true };
    const status = {
      claude: { loggedIn: true, authMethod: "stored-compatible" },
      codex: { loggedIn: false },
    };
    const stall = (signal?: AbortSignal | null) =>
      new Promise<Response>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    let providerReads = 0;
    let refreshes = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") return ok({ ...status, anthropicCompatible: configured });
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        if (++providerReads === 1 && action === "provider details") return stall(init?.signal);
        return ok({ providers: [{ id: "minimax", name: "MiniMax", kind: "preset" }], configured });
      }
      if (url === "/api/ai-tools/refresh") {
        if (++refreshes === 1 && action === "manual refresh") return stall(init?.signal);
        return ok({ ...status, claude: { ...status.claude, anthropicCompatible: configured } });
      }
      return ok({ defaultProvider: null });
    });
    render(<AiToolsPanel />);
    const change = await screen.findByRole("button", { name: "Change" });
    rs.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.click(
      action === "provider details" ? change : screen.getByRole("button", { name: "Refresh" }),
    );
    await act(async () => rs.advanceTimersByTimeAsync(30_100));
    rs.useRealTimers();

    if (action === "provider details") {
      const dialog = within(screen.getByRole("dialog", { name: "Other API providers" }));
      await userEvent.click(await dialog.findByRole("button", { name: "Retry" }));
      await waitFor(() =>
        expect(dialog.getByRole("combobox", { name: "Provider" }).hasAttribute("disabled")).toBe(
          false,
        ),
      );
      expect(providerReads).toBe(2);
    } else {
      expect((await screen.findByRole("alert")).textContent).toBe(
        "Could not refresh AI tools. Please try again.",
      );
      expect(change.hasAttribute("disabled")).toBe(false);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(refreshes).toBe(2);
    }
  });

  it("waits for the logout decision after opening a prepared connection and returning to General", async () => {
    preparePhoneSettings();
    const state = {
      provider: "anthropic",
      signedIn: { anthropic: true, openai: true, rome_credits: false },
      followingChats: 0,
    };
    const newDecision = Promise.withResolvers<Response>();
    let revealed = false;
    const logouts: unknown[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: true }, codex: { loggedIn: true } });
      }
      if (url === "/api/ai-tools/default")
        return revealed ? newDecision.promise : ok({ defaultProvider: state });
      if (url === "/api/ai-tools/claude/logout" && init?.method === "POST") {
        logouts.push(JSON.parse(String(init.body)));
      }
      return ok({});
    });
    render(
      <MemoryRouter initialEntries={["/settings/general"]}>
        <Routes>
          <Route
            path="/settings/general"
            element={
              <>
                <Link to="/settings/connections/github">Open connection</Link>
                <AiToolsPanel />
              </>
            }
          />
          <Route
            path="/settings/connections/github"
            element={<Link to="/settings/general">Return to General</Link>}
          />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByText("Default");
    await userEvent.click(screen.getByRole("link", { name: "Open connection" }));
    expect(screen.queryByText("Default")).toBeNull();
    revealed = true;
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    await userEvent.click(screen.getByRole("link", { name: "Return to General" }));

    const [logout] = await screen.findAllByRole("button", { name: "Log out" });
    await userEvent.click(logout);
    const dialog = within(screen.getByRole("dialog", { name: "Log out of Claude?" }));
    const confirm = dialog.getByRole("button", { name: "Log out" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    await act(async () =>
      newDecision.resolve(ok({ defaultProvider: { ...state, followingChats: 1 } })),
    );
    await userEvent.click(await dialog.findByRole("checkbox", { name: "Move existing chats too" }));
    await userEvent.click(confirm);
    await waitFor(() => expect(logouts).toEqual([{ moveExisting: false }]));
  });

  it.each([
    ["set default", "success"],
    ["log out", "success"],
    ["remove key", "server error"],
    ["log out", "timeout"],
  ] as const)("uses the current default-provider choice before %s in prepared General (%s)", async (action, outcome) => {
    preparePhoneSettings();
    const removing = action === "remove key";
    const configured = removing
      ? {
          provider: "minimax",
          providerName: "MiniMax",
          hasApiKey: true,
          updatedAt: "2026-07-12T00:00:00.000Z",
        }
      : null;
    const control = {
      "set default": {
        button: "Set as default",
        confirm: "Make default",
        title: /Make ChatGPT the default/,
        url: "/api/ai-tools/default",
        method: "PUT",
      },
      "log out": {
        button: "Log out",
        confirm: "Log out",
        title: "Log out of Claude?",
        url: "/api/ai-tools/claude/logout",
        method: "POST",
      },
      "remove key": {
        button: "Remove",
        confirm: "Remove",
        title: "Remove MiniMax API key?",
        url: "/api/ai-tools/anthropic-compatible-credentials",
        method: "DELETE",
      },
    }[action];
    const state = {
      provider: "anthropic",
      signedIn: { anthropic: true, openai: true, rome_credits: false },
      followingChats: 0,
    };
    let opened = false;
    let visibleReads = 0;
    const visibleDecision = Promise.withResolvers<Response>();
    const changes: unknown[] = [];
    const fresh = () => ok({ defaultProvider: { ...state, followingChats: 1 } });
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === control.url && init?.method === control.method) {
        changes.push(JSON.parse(String(init.body)));
        return ok({ defaultProvider: { ...state, provider: "openai" } });
      }
      if (url === "/api/ai-tools/status") {
        return ok({
          claude: removing
            ? { loggedIn: true, authMethod: "stored-compatible" }
            : { loggedIn: true },
          codex: { loggedIn: true },
          anthropicCompatible: configured,
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") return ok({ configured });
      if (url === "/api/ai-tools/default") {
        if (!opened) return ok({ defaultProvider: state });
        if (++visibleReads !== 1) return fresh();
        if (outcome === "timeout") {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => visibleDecision.reject(signal.reason), {
            once: true,
          });
        }
        return visibleDecision.promise;
      }
      return ok({});
    });
    render(<AiToolsPanel />);
    await screen.findByText("Default");
    const [openDialog] = await screen.findAllByRole("button", { name: control.button });
    if (outcome === "timeout") rs.useFakeTimers({ shouldAdvanceTime: true });
    opened = true;
    await act(async () => window.dispatchEvent(new Event("rome:settings-open")));
    await waitFor(() => expect(visibleReads).toBe(1));

    fireEvent.click(openDialog);
    const dialog = within(await screen.findByRole("dialog", { name: control.title }));
    const confirm = dialog.getByRole("button", { name: control.confirm });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    if (outcome === "timeout") {
      await act(async () => rs.advanceTimersByTimeAsync(15_100));
      rs.useRealTimers();
    } else {
      await act(async () =>
        visibleDecision.resolve(
          outcome === "server error" ? new Response(null, { status: 503 }) : fresh(),
        ),
      );
    }
    if (outcome !== "success") {
      expect(confirm.hasAttribute("disabled")).toBe(true);
      await userEvent.click(await dialog.findByRole("button", { name: "Retry" }));
    }
    await userEvent.click(await dialog.findByRole("checkbox", { name: "Move existing chats too" }));
    expect(visibleReads).toBe(outcome === "success" ? 1 : 2);
    await userEvent.click(confirm);
    await waitFor(() =>
      expect(changes).toEqual([
        action === "set default"
          ? { provider: "openai", moveExisting: false }
          : { moveExisting: false },
      ]),
    );
  });

  it.each([
    [true, "chatgpt", true],
    [true, "apikey", false],
    [true, undefined, false],
    [false, "chatgpt", false],
  ] as const)("limits ChatGPT credits controls to loggedIn=%s, authMode=%s", async (loggedIn, authMode, visible) => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      if (String(input) === "/api/ai-tools/status")
        return ok({
          codex: {
            loggedIn,
            authMode,
            usage: {
              checkedAt: new Date().toISOString(),
              source: "test",
              fiveHour: { usedPercent: 100 },
            },
          },
        });
      if (String(input) === "/api/settings") return ok({ "aiTools.codex.allowCredits": true });
      return ok({});
    }) as typeof fetch);
    render(<AiToolsPanel showUsage />);
    await screen.findByRole("button", { name: "Refresh" });
    await screen.findAllByText(loggedIn ? "Connected" : "Not connected");
    if (visible) {
      expect(await screen.findByRole("button", { name: "Settings" })).toBeTruthy();
      expect(await screen.findByRole("group", { name: "ChatGPT credits" })).toBeTruthy();
    } else {
      expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
      expect(screen.queryByRole("group", { name: "ChatGPT credits" })).toBeNull();
    }
  });

  it.each([
    [false, { hasCredits: true, unlimited: false, balance: "125.75" }, undefined, null],
    [
      true,
      { hasCredits: true, unlimited: false, balance: "12500.750000" },
      undefined,
      "12,501 credits remaining",
    ],
    [true, { hasCredits: false, unlimited: false, balance: "0" }, undefined, "0 credits remaining"],
    [true, { hasCredits: true, unlimited: true }, undefined, "Unlimited"],
    [true, { hasCredits: false, unlimited: false }, undefined, "No credits available"],
    [true, { hasCredits: true, unlimited: false }, undefined, "Balance unavailable"],
    [true, undefined, undefined, "Balance unavailable"],
    [
      true,
      { hasCredits: true, unlimited: false, balance: "125.75" },
      "Offline",
      "Balance unavailable",
    ],
  ])("shows ChatGPT credit balance only when enabled=%s, credits=%s, error=%s", async (enabled, credits, error, expected) => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status")
        return ok({
          codex: {
            loggedIn: true,
            authMode: "chatgpt",
            usage: {
              checkedAt: new Date().toISOString(),
              source: "test",
              fiveHour: { usedPercent: 100 },
              credits,
              error,
            },
          },
        });
      if (url === "/api/settings") return ok({ "aiTools.codex.allowCredits": enabled });
      return ok({});
    }) as typeof fetch);
    render(<AiToolsPanel showUsage />);
    await screen.findByRole("button", { name: "Settings" });
    if (expected === null) {
      expect(screen.queryByRole("group", { name: "ChatGPT credits" })).toBeNull();
    } else {
      const row = await screen.findByRole("group", { name: "ChatGPT credits" });
      expect(within(row).getByText(expected)).toBeTruthy();
      expect(within(row).queryByRole("progressbar")).toBeNull();
    }
  });

  it("requires confirmation on every enable and keeps failed confirmation open", async () => {
    const stored: Record<string, unknown> = {};
    let fail = false;
    const writes: unknown[] = [];
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status")
        return ok({ codex: { loggedIn: true, authMode: "chatgpt" } });
      if (url === "/api/settings") {
        if (init?.method === "PUT") {
          const body = JSON.parse(String(init.body));
          writes.push(body);
          if (fail)
            return { ok: false, status: 500, json: async () => ({ error: "Failed" }) } as Response;
          Object.assign(stored, body);
          return ok({ ok: true });
        }
        return ok(stored);
      }
      return ok({});
    }) as typeof fetch);
    const view = render(<AiToolsPanel />);
    const openCredits = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Settings" }));
      const item = await screen.findByRole("menuitemcheckbox", { name: "Allow credit usage" });
      await waitFor(() => expect(item.getAttribute("aria-disabled")).not.toBe("true"));
      await userEvent.click(item);
    };
    await openCredits();
    const dialog = await screen.findByRole("dialog", { name: "Enable credit usage?" });
    expect(within(dialog).getByText(/may spend credits right away/)).toBeTruthy();
    expect(
      within(dialog).getByRole("link", { name: "View ChatGPT usage" }).getAttribute("href"),
    ).toBe("https://chatgpt.com/settings/usage");
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(writes).toHaveLength(0);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes).toHaveLength(0);
    await openCredits();
    fail = true;
    await userEvent.click(await screen.findByRole("button", { name: "Enable", exact: true }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(stored["aiTools.codex.allowCredits"]).toBeUndefined();
    expect(screen.getByRole("dialog")).toBeTruthy();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Enable", exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(stored).toEqual({ "aiTools.codex.allowCredits": true });
    view.unmount();
    render(<AiToolsPanel />);
    await openCredits();
    await waitFor(() => expect(stored["aiTools.codex.allowCredits"]).toBe(false));
    expect(screen.queryByRole("dialog")).toBeNull();
    const writesBeforeEnable = writes.length;
    await userEvent.click(screen.getByRole("menuitemcheckbox", { name: "Allow credit usage" }));
    expect(await screen.findByRole("dialog", { name: "Enable credit usage?" })).toBeTruthy();
    expect(stored["aiTools.codex.allowCredits"]).toBe(false);
    expect(writes).toHaveLength(writesBeforeEnable);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(stored["aiTools.codex.allowCredits"]).toBe(false);
    await openCredits();
    await userEvent.click(await screen.findByRole("button", { name: "Enable", exact: true }));
    await waitFor(() => expect(stored["aiTools.codex.allowCredits"]).toBe(true));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps credits in the settings dropdown and preserves the value when saving fails", async () => {
    let enabled = true;
    let fail = true;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status")
        return ok({ codex: { loggedIn: true, authMode: "chatgpt" } });
      if (url === "/api/settings") {
        if (init?.method === "PUT") {
          if (fail)
            return { ok: false, status: 500, json: async () => ({ error: "Failed" }) } as Response;
          enabled = JSON.parse(String(init.body))["aiTools.codex.allowCredits"];
          return ok({ ok: true });
        }
        return ok({ "aiTools.codex.allowCredits": enabled });
      }
      return ok({});
    }) as typeof fetch);
    render(<AiToolsPanel />);
    expect(screen.queryByRole("menuitemcheckbox")).toBeNull();
    const settingsButton = await screen.findByRole("button", { name: "Settings" });
    await userEvent.click(settingsButton);
    const toggle = await screen.findByRole("menuitemcheckbox", {
      name: "Allow credit usage",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(toggle.getAttribute("aria-disabled")).not.toBe("true"));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await userEvent.click(toggle);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menuitemcheckbox")).toBeNull());
    expect(document.activeElement).toBe(settingsButton);
  });

  it.each([
    false,
    true,
  ])("uses manual refresh to replace a stalled status read (General remounted=%s)", async (remount) => {
    const status = Promise.withResolvers<Response>();
    const manual = Promise.withResolvers<Response>();
    const configured = {
      provider: "custom",
      providerName: "Custom",
      hasApiKey: true,
      updatedAt: "2026-07-16T00:00:00.000Z",
    };
    const env = { ANTHROPIC_BASE_URL: "https://provider.example" };
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return status.promise;
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({
          providers: [{ id: "custom", name: "Custom", kind: "custom" }],
          configured: { ...configured, env },
        });
      }
      if (url === "/api/ai-tools/refresh" && init?.method === "POST") {
        return manual.promise;
      }
      return ok({});
    }) as typeof fetch);

    const { client } = renderGeneralWithConnections();
    const user = userEvent.setup();
    const refresh = await screen.findByRole("button", { name: "Refresh" });
    await user.click(refresh);

    expect(
      ((await screen.findByRole("button", { name: "Refreshing…" })) as HTMLButtonElement).disabled,
    ).toBe(true);
    if (remount) {
      await user.click(screen.getByRole("link", { name: "Connections" }));
      await user.click(screen.getByRole("link", { name: "General" }));
    }
    const refreshed = {
      claude: { loggedIn: true, authMethod: "stored-compatible", anthropicCompatible: configured },
      codex: {
        loggedIn: true,
        quotaExhausted: false,
        solAccess: true,
        lunaAccess: true,
        authMethod: "ChatGPT",
      },
    };
    manual.resolve(ok(refreshed));

    expect(await screen.findByText("Connected")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    await act(async () =>
      status.resolve(ok({ claude: { loggedIn: false }, codex: { loggedIn: false } })),
    );
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
    const change = screen.getByRole("button", { name: "Change" });
    await user.click(change);
    const editor = await screen.findByRole("textbox", { name: "Custom environment JSON" });
    expect(JSON.parse((editor as HTMLTextAreaElement).value)).toEqual({ env });
    expect(await readAiToolsStatus(client, { fresh: false })).toEqual({
      ...refreshed,
      anthropicCompatible: configured,
    });
  });

  it.each([
    false,
    true,
  ])("applies the current manual Refresh when General remounts (second Refresh=%s)", async (startSecondRefresh) => {
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const initial = { claude: { loggedIn: false }, codex: { loggedIn: true } };
    const older = { claude: { loggedIn: true }, codex: { loggedIn: true } };
    const newer = { claude: { loggedIn: false }, codex: { loggedIn: false } };
    let statusReads = 0;
    let refreshes = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        statusReads++;
        return ok(initial);
      }
      if (url === "/api/ai-tools/refresh")
        return ++refreshes === 1 ? first.promise : second.promise;
      return ok({ defaultProvider: null });
    });
    const { client } = renderGeneralWithConnections();
    await screen.findByText("Connected");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    fireEvent.click(screen.getByRole("link", { name: "Connections" }));
    fireEvent.click(screen.getByRole("link", { name: "General" }));
    await screen.findByText("Connected");
    expect(statusReads).toBe(1);

    if (startSecondRefresh) {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      expect(refreshes).toBe(2);
      await act(async () => first.resolve(ok(older)));
      expect(await readAiToolsStatus(client, { fresh: false })).toEqual(initial);
      await act(async () => second.resolve(ok(newer)));
    } else {
      expect(refreshes).toBe(1);
      await act(async () => first.resolve(ok(newer)));
    }
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.getAllByText("Not connected")).toHaveLength(2);
    expect(await readAiToolsStatus(client, { fresh: false })).toEqual(newer);
    expect(statusReads).toBe(1);
  });

  it("keeps a web logout after an earlier manual Refresh and a return to General", async () => {
    const refresh = Promise.withResolvers<Response>();
    const logoutStatus = Promise.withResolvers<Response>();
    const connected = { claude: { loggedIn: false }, codex: { loggedIn: true } };
    const signedOut = { claude: { loggedIn: false }, codex: { loggedIn: false } };
    let statusReads = 0;
    let loggedOut = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        statusReads++;
        return loggedOut ? logoutStatus.promise : ok(connected);
      }
      if (url === "/api/ai-tools/refresh") return refresh.promise;
      if (url === "/api/ai-tools/codex/logout" && init?.method === "POST") loggedOut = true;
      return ok({ defaultProvider: null });
    });
    const { client } = renderGeneralWithConnections();
    await screen.findByText("Connected");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    fireEvent.click(screen.getByRole("link", { name: "Connections" }));
    fireEvent.click(screen.getByRole("link", { name: "General" }));
    await screen.findByText("Connected");

    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    const dialog = within(screen.getByRole("dialog", { name: "Log out of ChatGPT?" }));
    const confirm = dialog.getByRole("button", { name: "Log out" });
    await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(statusReads).toBe(2));
    await act(async () => refresh.resolve(ok(connected)));
    await act(async () => logoutStatus.resolve(ok(signedOut)));
    expect(screen.queryByText("Connected")).toBeNull();

    fireEvent.click(screen.getByRole("link", { name: "Connections" }));
    fireEvent.click(screen.getByRole("link", { name: "General" }));
    expect(await readAiToolsStatus(client, { fresh: false })).toEqual(signedOut);
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("keeps a Claude login when an earlier Refresh finishes after a return to General", async () => {
    const refresh = Promise.withResolvers<Response>();
    const signedOut = { claude: { loggedIn: false }, codex: { loggedIn: false } };
    const signedIn = { ...signedOut, claude: { loggedIn: true } };
    let loggedIn = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") return ok(loggedIn ? signedIn : signedOut);
      if (url === "/api/ai-tools/refresh") return refresh.promise;
      return ok({ defaultProvider: null });
    });
    const { client } = renderGeneralWithConnections();
    await screen.findAllByText("Not connected");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    fireEvent.click(screen.getByRole("link", { name: "Connections" }));
    fireEvent.click(screen.getByRole("link", { name: "General" }));
    fireEvent.click(screen.getByRole("button", { name: "Log in" }));
    const complete = await screen.findByRole("button", { name: "Complete Claude login" });
    loggedIn = true;
    fireEvent.click(complete);
    await screen.findByText("Connected");

    await act(async () => refresh.resolve(ok(signedOut)));
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(await readAiToolsStatus(client, { fresh: false })).toEqual(signedIn);
  });

  it.each([
    false,
    true,
  ])("updates the remounted General panel when a web logout finishes (stale cache=%s)", async (stale) => {
    const logout = Promise.withResolvers<Response>();
    const remountRead = Promise.withResolvers<Response>();
    const postLogoutRead = Promise.withResolvers<Response>();
    const connected = { claude: { loggedIn: false }, codex: { loggedIn: true } };
    const signedOut = { claude: { loggedIn: false }, codex: { loggedIn: false } };
    let statusReads = 0;
    let loggedOut = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/codex/logout") return logout.promise;
      if (url === "/api/ai-tools/status") {
        statusReads += 1;
        if (loggedOut) return postLogoutRead.promise;
        return statusReads === 1 ? ok(connected) : remountRead.promise;
      }
      return ok({ defaultProvider: null });
    });
    const { client } = renderGeneralWithConnections();
    await screen.findByText("Connected");
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    const dialog = within(screen.getByRole("dialog", { name: "Log out of ChatGPT?" }));
    const confirm = dialog.getByRole("button", { name: "Log out" });
    await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
    fireEvent.click(confirm);
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    if (stale)
      client.setQueryData(["ai-tools-status"], connected, { updatedAt: Date.now() - 6000 });
    fireEvent.click(screen.getByRole("link", { name: "Connections" }));
    fireEvent.click(screen.getByRole("link", { name: "General" }));
    if (stale) await waitFor(() => expect(statusReads).toBe(2));
    else await screen.findByText("Connected");
    expect(statusReads).toBe(stale ? 2 : 1);

    loggedOut = true;
    await act(async () => logout.resolve(ok({})));
    await waitFor(() => expect(statusReads).toBe(stale ? 3 : 2));
    await act(async () => {
      postLogoutRead.resolve(ok(signedOut));
      remountRead.resolve(ok(connected));
    });
    expect(await readAiToolsStatus(client, { fresh: false })).toEqual(signedOut);
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.getAllByText("Not connected")).toHaveLength(2);
  });

  it("waits for a new default-provider decision after a web logout even if status fails", async () => {
    const currentDecision = Promise.withResolvers<Response>();
    const before = {
      provider: "anthropic",
      signedIn: { anthropic: true, openai: true, rome_credits: false },
      followingChats: 1,
    };
    const after = { ...before, signedIn: { ...before.signedIn, openai: false } };
    let loggedOut = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      switch (String(input)) {
        case "/api/ai-tools/default":
          return loggedOut ? currentDecision.promise : ok({ defaultProvider: before });
        case "/api/ai-tools/status":
          return loggedOut
            ? new Response(null, { status: 503 })
            : ok({
                claude: { loggedIn: true },
                codex: { loggedIn: true },
                anthropicCompatible: null,
              });
        case "/api/ai-tools/codex/logout":
          loggedOut = true;
          return ok({});
        default:
          return ok({});
      }
    });
    render(<AiToolsPanel />);
    await screen.findByText("Default");
    const [, logOutOfChatGPT] = screen.getAllByRole("button", { name: "Log out" });
    fireEvent.click(logOutOfChatGPT);
    const chatgpt = within(screen.getByRole("dialog", { name: "Log out of ChatGPT?" }));
    const confirmChatGPT = chatgpt.getByRole("button", { name: "Log out" });
    await waitFor(() => expect(confirmChatGPT.hasAttribute("disabled")).toBe(false));
    fireEvent.click(confirmChatGPT);
    await screen.findByRole("alert");

    const [logOutOfClaude] = screen.getAllByRole("button", { name: "Log out" });
    fireEvent.click(logOutOfClaude);
    const claude = within(screen.getByRole("dialog", { name: "Log out of Claude?" }));
    const confirmClaude = claude.getByRole("button", { name: "Log out" });
    expect(confirmClaude.hasAttribute("disabled")).toBe(true);
    await act(async () => currentDecision.resolve(ok({ defaultProvider: after })));
    await waitFor(() => expect(confirmClaude.hasAttribute("disabled")).toBe(false));
  });

  it("shows a usage probe failure instead of an old percentage and recovers on refresh", async () => {
    let refreshCount = 0;
    const snapshot = (usedPercent: number) => ({
      checkedAt: "2026-09-28T17:00:00.000Z",
      source: "test",
      sevenDay: { usedPercent },
    });
    const codex = { loggedIn: true, usage: snapshot(29) };
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: true, usage: snapshot(100) }, codex });
      }
      if (url === "/api/ai-tools/refresh") {
        refreshCount += 1;
        return ok({
          claude: {
            loggedIn: true,
            usage:
              refreshCount === 1
                ? { ...snapshot(100), error: "Claude usage request failed with HTTP 429" }
                : snapshot(2),
          },
          codex,
        });
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    expect(await screen.findByText("100%")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Usage is unavailable right now.",
    );
    expect(screen.queryByText("100%")).toBeNull();
    expect(screen.getByText("29%")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("2%")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says when Claude's quota is used up, and when that can't be confirmed", async () => {
    let claude: Record<string, unknown> = {
      loggedIn: true,
      authMethod: "claude.ai",
      quotaExhausted: true,
      quotaExhaustedUntil: "2026-12-09T01:59:00.000Z",
      quotaUnconfirmed: true,
    };
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status" || url === "/api/ai-tools/refresh") {
        return ok({ claude, codex: { loggedIn: false } });
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    expect(await screen.findByText("Quota status unknown")).toBeTruthy();
    expect(screen.getByText(/Retry in a chat, or send a message, to check/)).toBeTruthy();
    expect(screen.queryByText("Connected")).toBeNull();

    claude = { ...claude, quotaUnconfirmed: undefined };
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("Quota used up")).toBeTruthy();
    expect(screen.queryByText(/Retry in a chat/)).toBeNull();
  });

  it("keeps a refresh failure visible", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: false }, codex: { loggedIn: false } });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      if (url === "/api/ai-tools/refresh" && init?.method === "POST") {
        return {
          ok: false,
          status: 500,
          json: async () => ({ error: "AI tool refresh failed." }),
        } as Response;
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Refresh" }));

    expect((await screen.findByRole("alert")).textContent).toBe("AI tool refresh failed.");
    expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it.each([
    "unreadable JSON",
    "missing provider",
  ])("keeps the pending status when Refresh returns %s", async (failure) => {
    const status = Promise.withResolvers<Response>();
    let refreshes = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") return status.promise;
      if (url === "/api/ai-tools/default") return ok({ defaultProvider: null });
      if (url !== "/api/ai-tools/refresh") return ok({});
      if (++refreshes > 1) {
        return ok({ claude: { quotaExhausted: false }, codex: { quotaExhausted: false } });
      }
      return failure === "unreadable JSON"
        ? new Response("{", { status: 200 })
        : ok({ claude: { loggedIn: false } });
    });
    render(<AiToolsPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Refresh" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not refresh AI tools. Please try again.",
    );

    await act(async () =>
      status.resolve(ok({ claude: { loggedIn: false }, codex: { loggedIn: true } })),
    );
    expect(await screen.findByText("Connected")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.queryByText("Connected")).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("AI Tools destructive actions", () => {
  it("confirms Claude logout and keeps an endpoint failure visible", async () => {
    let logoutCalls = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: true }, codex: { loggedIn: false } });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      if (url === "/api/ai-tools/claude/logout" && init?.method === "POST") {
        logoutCalls += 1;
        return {
          ok: false,
          status: 500,
          json: async () => ({ error: "Claude logout was rejected." }),
        } as Response;
      }
      if (url === "/api/ai-tools/default") return ok({ defaultProvider: null });
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Log out" }));

    expect(logoutCalls).toBe(0);
    const dialog = screen.getByRole("dialog", { name: "Log out of Claude?" });
    expect(within(dialog).getByText("Logs out on this server only.")).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(logoutCalls).toBe(1));
    expect(within(dialog).getByText("Claude logout was rejected.")).toBeTruthy();
  });

  it("confirms removing a saved provider key before deleting it", async () => {
    let removed = false;
    let deleteCalls = 0;
    const configured = {
      provider: "minimax",
      providerName: "MiniMax",
      hasApiKey: true,
      updatedAt: "2026-07-12T00:00:00.000Z",
    };
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({
          claude: removed
            ? { loggedIn: false }
            : { loggedIn: true, authMethod: "stored-compatible", accountType: "MiniMax" },
          codex: { loggedIn: false },
          anthropicCompatible: removed ? null : configured,
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({
          providers: [
            {
              id: "minimax",
              name: "MiniMax",
              kind: "preset",
              baseUrl: "https://api.minimaxi.com/anthropic",
              apiKeyEnvVar: "ANTHROPIC_AUTH_TOKEN",
            },
          ],
          configured,
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-credentials" && init?.method === "DELETE") {
        deleteCalls += 1;
        removed = true;
        return ok({});
      }
      if (url === "/api/ai-tools/default") return ok({ defaultProvider: null });
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Remove" }));

    expect(deleteCalls).toBe(0);
    const dialog = await screen.findByRole("dialog", { name: "Remove MiniMax API key?" });
    expect(
      within(dialog).getByText(
        "Claude sessions stop using MiniMax. Restoring it requires a new key.",
      ),
    ).toBeTruthy();

    await user.click(within(dialog).getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(deleteCalls).toBe(1));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Remove MiniMax API key?" })).toBeNull(),
    );
  });

  it("verifies the current provider before showing Remove in prepared General", async () => {
    preparePhoneSettings();
    const before = { provider: "minimax", providerName: "MiniMax", hasApiKey: true };
    const after = { provider: "deepseek", providerName: "DeepSeek", hasApiKey: true };
    const verification = Promise.withResolvers<Response>();
    let changed = false;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input) === "/api/ai-tools/status") {
        return changed
          ? verification.promise
          : ok({ claude: { loggedIn: true }, anthropicCompatible: before });
      }
      return ok({ defaultProvider: null });
    });
    render(<AiToolsPanel />);
    expect(await screen.findByText("MiniMax")).toBeTruthy();
    changed = true;
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    const remove = screen.getByRole("button", { name: "Remove" });
    fireEvent.click(remove);
    expect(screen.queryByRole("dialog", { name: /Remove .* API key/ })).toBeNull();
    expect(remove.hasAttribute("disabled")).toBe(true);

    await act(async () =>
      verification.resolve(ok({ claude: { loggedIn: true }, anthropicCompatible: after })),
    );
    expect(await screen.findByRole("dialog", { name: "Remove DeepSeek API key?" })).toBeTruthy();
  });

  it("drops a pending Remove check when General is left", async () => {
    const before = { provider: "minimax", providerName: "MiniMax", hasApiKey: true };
    const after = { provider: "deepseek", providerName: "DeepSeek", hasApiKey: true };
    const verification = Promise.withResolvers<Response>();
    const initial = { claude: { loggedIn: true }, anthropicCompatible: before };
    let checking = false;
    let verificationSignal: AbortSignal | null | undefined;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      switch (String(input)) {
        case "/api/ai-tools/status":
          if (!checking) return ok(initial);
          verificationSignal = init?.signal;
          return verification.promise;
        case "/api/ai-tools/refresh":
          return ok({
            claude: { loggedIn: true, anthropicCompatible: after },
            codex: { loggedIn: false },
          });
        default:
          return ok({ defaultProvider: null });
      }
    });
    renderGeneralWithConnections();
    await screen.findByText("MiniMax");
    checking = true;
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    fireEvent.click(screen.getByRole("link", { name: "Connections" }));
    fireEvent.click(screen.getByRole("link", { name: "General" }));
    await screen.findByText("MiniMax");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("DeepSeek");

    await act(async () => verification.resolve(ok(initial)));
    expect(screen.getByText("DeepSeek")).toBeTruthy();
    expect(verificationSignal?.aborted).toBe(true);
  });

  it("names the provider found by Change after returning to General", async () => {
    preparePhoneSettings();
    const before = { provider: "minimax", providerName: "MiniMax", hasApiKey: true };
    const after = { provider: "deepseek", providerName: "DeepSeek", hasApiKey: true };
    let configured = before;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      switch (String(input)) {
        case "/api/ai-tools/status":
          return ok({ claude: { loggedIn: true }, anthropicCompatible: configured });
        case "/api/ai-tools/anthropic-compatible-providers":
          return ok({
            providers: [{ id: "deepseek", name: "DeepSeek", kind: "preset" }],
            configured,
          });
        default:
          return ok({ defaultProvider: null });
      }
    });
    renderGeneralWithConnections();
    expect(await screen.findByText("MiniMax")).toBeTruthy();
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    configured = after;
    await userEvent.click(screen.getByRole("button", { name: "Change" }));
    const editor = within(screen.getByRole("dialog", { name: "Other API providers" }));
    await editor.findByText("DeepSeek");
    const cancel = editor.getAllByRole("button", { name: "Cancel" }).at(-1)!;
    await userEvent.click(cancel);

    fireEvent.click(screen.getByRole("link", { name: "Connections" }));
    fireEvent.click(screen.getByRole("link", { name: "General" }));
    expect(await screen.findByText("DeepSeek")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(await screen.findByRole("dialog", { name: "Remove DeepSeek API key?" })).toBeTruthy();
  });
});

describe("AI Tools provider presentation", () => {
  it("supports the onboarding visibility and connection-state contract", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: false }, codex: { loggedIn: true } });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      return ok({});
    }) as typeof fetch);
    const onConnectedChange = rs.fn();

    render(
      <AiToolsPanel
        hiddenProviders={["gemini"]}
        showHeader={false}
        onConnectedChange={onConnectedChange}
      />,
    );

    expect(await screen.findByText("ChatGPT")).toBeTruthy();
    expect(screen.getByText("Claude")).toBeTruthy();
    expect(screen.queryByText("Gemini")).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    const claudeLogin = screen.getByRole("button", { name: "Log in" });
    const apiKey = screen.getByRole("button", { name: "API key" });
    expect(screen.getByRole("button", { name: "Log out" })).toBeTruthy();
    expect(screen.getByText("ChatGPT").closest(".bg-surface")).toBeTruthy();
    expect(claudeLogin.parentElement).toBe(apiKey.parentElement);
    expect(claudeLogin.parentElement?.getAttribute("role")).toBe("group");
    expect(
      claudeLogin.compareDocumentPosition(apiKey) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await waitFor(() => expect(onConnectedChange).toHaveBeenLastCalledWith(true));
  });

  it("shows ChatGPT before Claude", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: false }, codex: { loggedIn: false } });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);

    const chatgpt = await screen.findByText("ChatGPT");
    const claude = screen.getByText("Claude");
    expect(screen.getByRole("button", { name: "Browser" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Device code" })).toBeTruthy();
    expect(chatgpt.compareDocumentPosition(claude) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("puts the default first", async () => {
    let state = {
      claude: { loggedIn: true },
      codex: { loggedIn: false },
      provider: "anthropic",
    };
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: state.claude, codex: state.codex });
      }
      if (url === "/api/ai-tools/default") {
        return ok({
          defaultProvider: {
            provider: state.provider,
            signedIn: {
              anthropic: state.claude.loggedIn,
              openai: state.codex.loggedIn,
              rome_credits: false,
            },
            followingChats: 0,
            romeCreditsUsable: false,
          },
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      return ok({});
    }) as typeof fetch);

    const { unmount } = render(<AiToolsPanel showUsage />);
    await screen.findByText("Default");
    expect(
      screen.getByText("Claude").compareDocumentPosition(screen.getByText("ChatGPT")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    unmount();

    state = { claude: { loggedIn: true }, codex: { loggedIn: true }, provider: "openai" };
    render(<AiToolsPanel showUsage />);
    await screen.findByText("Default");
    await waitFor(() =>
      expect(
        screen.getByText("ChatGPT").compareDocumentPosition(screen.getByText("Claude")) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy(),
    );
    expect(screen.getByRole("button", { name: "Set as default" })).toBeTruthy();
  });

  it("shows the API provider logo and source instead of Claude login controls", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({
          claude: {
            loggedIn: true,
            authMethod: "stored-compatible",
            accountType: "MiniMax",
          },
          codex: { loggedIn: true, authMethod: "ChatGPT" },
          anthropicCompatible: {
            provider: "minimax",
            providerName: "MiniMax",
            hasApiKey: true,
            updatedAt: "2026-07-12T00:00:00.000Z",
          },
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({
          providers: [
            {
              id: "minimax",
              name: "MiniMax",
              baseUrl: "https://api.minimaxi.com/anthropic",
              apiKeyEnvVar: "ANTHROPIC_AUTH_TOKEN",
            },
          ],
          configured: {
            provider: "minimax",
            providerName: "MiniMax",
            hasApiKey: true,
            updatedAt: "2026-07-12T00:00:00.000Z",
          },
        });
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);

    expect(await screen.findByText("API key active")).toBeTruthy();
    expect(screen.getByText("MiniMax")).toBeTruthy();
    expect(screen.queryByText("Logging in via")).toBeNull();
    expect(document.querySelector('img[src="/provider-logos/minimax.svg"]')).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Log out" })).toHaveLength(1);
    const changeProvider = screen.getByRole("button", { name: "Change" });
    const removeProvider = screen.getByRole("button", { name: "Remove" });
    expect(
      changeProvider.compareDocumentPosition(removeProvider) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByText("Other API providers")).toBeNull();

    const user = userEvent.setup();
    await user.click(changeProvider);
    expect(screen.getByRole("heading", { name: "Other API providers" })).toBeTruthy();

    const providerSelect = screen.getByRole("combobox");
    expect(providerSelect.querySelector('img[src="/provider-logos/minimax.svg"]')).toBeTruthy();

    await user.click(providerSelect);
    expect(
      screen
        .getByRole("option", { name: "MiniMax" })
        .querySelector('img[src="/provider-logos/minimax.svg"]'),
    ).toBeTruthy();
  });

  it("edits one custom environment through JSON and key-value views", async () => {
    let savedBody: Record<string, unknown> | null = null;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: false }, codex: { loggedIn: false } });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({
          providers: [
            {
              id: "minimax",
              name: "MiniMax",
              kind: "preset",
              baseUrl: "https://api.minimaxi.com/anthropic",
              apiKeyEnvVar: "ANTHROPIC_AUTH_TOKEN",
            },
            { id: "custom", name: "Custom", kind: "custom" },
          ],
          configured: null,
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-credentials" && init?.method === "PUT") {
        savedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return ok({
          configured: {
            provider: "custom",
            providerName: "Custom",
            hasApiKey: true,
            env: {
              ANTHROPIC_AUTH_TOKEN: "ark-key",
              ANTHROPIC_BASE_URL: "https://ark.cn-beijing.volces.com/api/plan",
              ANTHROPIC_MODEL: "ep-model-updated",
            },
            updatedAt: "2026-07-16T00:00:00.000Z",
          },
        });
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "API key" }));
    await user.click(screen.getByRole("combobox"));
    await user.click(screen.getByRole("option", { name: "Custom" }));

    const json = screen.getByRole("textbox", { name: "Custom environment JSON" });
    fireEvent.change(json, {
      target: {
        value: JSON.stringify(
          {
            env: {
              ANTHROPIC_AUTH_TOKEN: "ark-key",
              ANTHROPIC_BASE_URL: "https://ark.cn-beijing.volces.com/api/plan",
              ANTHROPIC_MODEL: "ep-model",
            },
          },
          null,
          2,
        ),
      },
    });

    await user.click(screen.getByRole("radio", { name: "Key / value" }));
    const modelValue = screen.getByRole("textbox", { name: "Environment variable 3 value" });
    expect((modelValue as HTMLInputElement).value).toBe("ep-model");
    await user.clear(modelValue);
    await user.type(modelValue, "ep-model-updated");

    await user.click(screen.getByRole("radio", { name: "Paste JSON" }));
    expect(
      (screen.getByRole("textbox", { name: "Custom environment JSON" }) as HTMLTextAreaElement)
        .value,
    ).toContain('"ANTHROPIC_MODEL": "ep-model-updated"');

    await user.click(screen.getByRole("button", { name: "Save configuration" }));
    await waitFor(() => expect(savedBody).not.toBeNull());
    expect(savedBody).toEqual({
      provider: "custom",
      env: {
        ANTHROPIC_AUTH_TOKEN: "ark-key",
        ANTHROPIC_BASE_URL: "https://ark.cn-beijing.volces.com/api/plan",
        ANTHROPIC_MODEL: "ep-model-updated",
      },
    });
  });

  it("edits a stored custom API token as a literal value", async () => {
    let savedBody: Record<string, unknown> | null = null;
    let providerReads = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({
          claude: { loggedIn: true, authMethod: "stored-compatible", accountType: "Custom" },
          codex: { loggedIn: false },
          anthropicCompatible: {
            provider: "custom",
            providerName: "Custom",
            hasApiKey: true,
            updatedAt: "2026-07-16T00:00:00.000Z",
          },
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        providerReads++;
        return ok({
          providers: [{ id: "custom", name: "Custom", kind: "custom" }],
          configured: {
            provider: "custom",
            providerName: "Custom",
            hasApiKey: true,
            env: {
              ANTHROPIC_AUTH_TOKEN: "ark-key",
              ANTHROPIC_BASE_URL: "https://ark.example.com/api/plan",
              ANTHROPIC_MODEL: "ep-one",
            },
            updatedAt: "2026-07-16T00:00:00.000Z",
          },
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-credentials" && init?.method === "PUT") {
        savedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return ok({});
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);
    const user = userEvent.setup();
    const change = await screen.findByRole("button", { name: "Change" });
    expect(providerReads).toBe(0);
    await user.click(change);
    const json = await screen.findByRole("textbox", { name: "Custom environment JSON" });
    expect(providerReads).toBe(1);
    expect((json as HTMLTextAreaElement).value).toContain('"ANTHROPIC_AUTH_TOKEN": "ark-key"');
    fireEvent.change(json, {
      target: { value: (json as HTMLTextAreaElement).value.replace("ep-one", "ep-two") },
    });
    await user.click(screen.getByRole("button", { name: "Save configuration" }));

    await waitFor(() => expect(savedBody).not.toBeNull());
    expect(savedBody).toEqual({
      provider: "custom",
      env: {
        ANTHROPIC_AUTH_TOKEN: "ark-key",
        ANTHROPIC_BASE_URL: "https://ark.example.com/api/plan",
        ANTHROPIC_MODEL: "ep-two",
      },
    });
  });

  it("explains that an environment API key must be removed from runtime configuration", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({
          claude: {
            loggedIn: true,
            authMethod: "environment",
            accountType: "API key",
          },
          codex: { loggedIn: false },
        });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      return ok({});
    }) as typeof fetch);

    render(<AiToolsPanel showUsage />);

    expect(await screen.findByText("API key active")).toBeTruthy();
    expect(screen.getByText("Environment API key")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Log in" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.getByRole("button", { name: "API key" })).toBeTruthy();
  });
});

describe("AI Tools Rome credits", () => {
  function mockPanel(codexLoggedIn: boolean | undefined, credits: unknown, claudeLoggedIn = false) {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: claudeLoggedIn }, codex: { loggedIn: codexLoggedIn } });
      }
      if (url === "/api/ai-tools/anthropic-compatible-providers") {
        return ok({ providers: [], configured: null });
      }
      if (url === "/api/ai-tools/rome-credits") return ok({ credits });
      return ok({});
    }) as typeof fetch);
  }

  const credits = {
    grantedMicros: "10000000",
    balanceMicros: "7420000",
    availableMicros: "7420000",
    enabled: true,
  };

  it.each([
    "failure before reveal",
    "failure after reveal",
    "no credits",
  ])("opens prepared General with %s on the initial credits read", async (outcome) => {
    preparePhoneSettings();
    let creditReads = 0;
    let statusReads = 0;
    const firstCreditRead = Promise.withResolvers<Response>();
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        statusReads += 1;
        return ok({ claude: { loggedIn: false }, codex: { loggedIn: false } });
      }
      if (url === "/api/ai-tools/rome-credits") {
        creditReads += 1;
        return creditReads === 1 ? firstCreditRead.promise : ok({ credits });
      }
      return ok({ providers: [], configured: null });
    });
    render(<AiToolsPanel showRomeCredits />);
    await screen.findAllByText("Not connected");
    expect(creditReads).toBe(1);

    const failed = outcome !== "no credits";
    const firstReply = failed ? new Response(null, { status: 503 }) : ok({ credits: null });
    if (outcome !== "failure after reveal")
      await act(async () => firstCreditRead.resolve(firstReply));
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    if (outcome === "failure after reveal")
      await act(async () => firstCreditRead.resolve(firstReply));

    if (failed) expect(await screen.findByText("$7.42")).toBeTruthy();
    else expect(screen.queryByText("Rome credits")).toBeNull();
    expect(creditReads).toBe(failed ? 2 : 1);
    expect(statusReads).toBe(1);
  });

  it("shows what is left while credits pay", async () => {
    mockPanel(false, credits);
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("Rome credits")).toBeTruthy();
    expect(screen.getByText("In use")).toBeTruthy();
    expect(screen.getByText("$7.42")).toBeTruthy();
    expect(screen.getByText("of $10.00")).toBeTruthy();
  });

  it.each([
    false,
    true,
  ])("keeps the latest successful credits result when an older read answers later (manual read failed=%s)", async (manualFailed) => {
    preparePhoneSettings();
    const revealRead = Promise.withResolvers<Response>();
    let creditReads = 0;
    rs.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status" || url === "/api/ai-tools/refresh") {
        return ok({ claude: { loggedIn: false }, codex: { loggedIn: false } });
      }
      if (url === "/api/ai-tools/rome-credits") {
        creditReads++;
        if (creditReads === 1) return new Response(null, { status: 503 });
        if (creditReads === 2) return revealRead.promise;
        return manualFailed ? new Response(null, { status: 503 }) : ok({ credits });
      }
      return ok({ defaultProvider: null });
    });
    render(<AiToolsPanel showRomeCredits />);
    await screen.findAllByText("Not connected");
    act(() => window.dispatchEvent(new Event("rome:settings-open")));
    await waitFor(() => expect(creditReads).toBe(2));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Refresh" })));
    expect(creditReads).toBe(3);
    if (manualFailed) expect(screen.queryByText("$7.42")).toBeNull();
    else expect(screen.getByText("$7.42")).toBeTruthy();
    await act(async () => revealRead.resolve(ok({ credits: manualFailed ? credits : null })));
    expect(screen.getByText("$7.42")).toBeTruthy();
  });

  it("hides credits while ChatGPT is logged in", async () => {
    mockPanel(true, credits);
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("ChatGPT")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Rome credits")).toBeNull();
  });

  it("hides credits while the ChatGPT login is still unknown", async () => {
    mockPanel(undefined, credits);
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("ChatGPT")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Rome credits")).toBeNull();
  });

  it("hides credits while Claude is logged in", async () => {
    mockPanel(false, credits, true);
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("ChatGPT")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Rome credits")).toBeNull();
  });

  it("shows credits the caller already read without reading them again", async () => {
    const fetchSpy = rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") {
        return ok({ claude: { loggedIn: false }, codex: { loggedIn: false } });
      }
      return ok({ providers: [], configured: null });
    }) as typeof fetch);
    render(<AiToolsPanel showRomeCredits romeCredits={credits} />);

    expect(await screen.findByText("In use")).toBeTruthy();
    expect(fetchSpy.mock.calls.some(([input]) => String(input).includes("rome-credits"))).toBe(
      false,
    );
  });

  it("reads an overrun as used up rather than a negative balance", async () => {
    mockPanel(false, { ...credits, balanceMicros: "-12000", availableMicros: "-12000" });
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("Used up")).toBeTruthy();
    expect(screen.getByText("$0.00")).toBeTruthy();
  });

  it("marks paused credits", async () => {
    mockPanel(false, { ...credits, enabled: false });
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("Paused")).toBeTruthy();
  });

  it("waits for a status read that succeeds before showing the row", async () => {
    rs.spyOn(globalThis, "fetch").mockImplementation((async (input) => {
      const url = String(input);
      if (url === "/api/ai-tools/status") throw new Error("offline");
      if (url === "/api/ai-tools/rome-credits") return ok({ credits });
      return ok({ providers: [], configured: null });
    }) as typeof fetch);
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("ChatGPT")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Rome credits")).toBeNull();
  });

  it("hides the row for an account that was never granted credits", async () => {
    mockPanel(false, null);
    render(<AiToolsPanel showRomeCredits />);

    expect(await screen.findByText("ChatGPT")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("Rome credits")).toBeNull());
  });
});
