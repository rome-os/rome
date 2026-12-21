// @rstest-environment jsdom
import { afterEach, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { type ReactNode, useEffect } from "react";
import { MemoryRouter, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useChatDraft } from "@/components/chat/composer/use-chat-draft";
import { readAiToolsStatus } from "@/hooks/use-ai-tools-status";
import { markSessionRead } from "@/lib/chat-api";
import { fetchJson } from "@/lib/fetch-json";
import {
  currentAuthEpoch,
  forgetChatDraftsForTests,
  loadChatDrafts,
  resetChatDraftsForTests,
  saveChatDraft,
  settleChatDraftWritesForTests,
} from "@/lib/chat-draft-storage";
import i18n, { clearExplicitAppLanguage, selectAppLanguage } from "@/i18n";
import { prepareSettingsPrerender } from "@/lib/settings-prerender";
import { accountOf, kindOf } from "@/test/kinds";
import App from "./App";

rs.mock("./lib/auth-state", () => ({
  useAuthStateSnapshot: () => ({ bootstrap: { phase: "ready" } }),
}));
rs.mock("./shell/AuthGate", () => ({
  AuthGate: ({ children }: { children: ReactNode }) => children,
}));
rs.mock("./shell/RomeShellLayout", () => ({ RomeShellLayout: Outlet }));
rs.mock("./pages/MemoryPage", () => ({ default: () => <p>Memory</p> }));
rs.mock("./pages/free/FreePage", () => ({
  default: function MainChat() {
    const { search } = useLocation();
    const { text } = useChatDraft("concierge");
    useEffect(() => {
      void markSessionRead("concierge");
    }, []);
    return (
      <>
        <output aria-label="Main Chat">{search}</output>
        <output aria-label="Message draft">{text}</output>
      </>
    );
  },
}));
rs.mock("./pages/SettingsDialog", () => ({
  default: ({ children, onClose }: { children: ReactNode; onClose: () => void }) => (
    <div>
      <button type="button" onClick={onClose}>
        Close Settings
      </button>
      {children}
    </div>
  ),
}));
rs.mock("./pages/SettingsTabPage", () => ({
  default: function SettingsSection() {
    const { pathname } = useLocation();
    return (
      <>
        <output aria-label="Settings section">{pathname}</output>
        <button type="button" onClick={() => selectAppLanguage("zh-CN")}>
          Select Chinese
        </button>
      </>
    );
  },
}));

const originalLocation = window.location.href;

afterEach(async () => {
  cleanup();
  await resetChatDraftsForTests();
  window.dispatchEvent(new Event("rome:settings-open"));
  window.history.replaceState(null, "", originalLocation);
  delete document.documentElement.dataset.romeSettingsPrerender;
  delete document.documentElement.dataset.romeSettingsPrerenderRouting;
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
  clearExplicitAppLanguage();
  await i18n.changeLanguage("en");
});

function DashboardLocation() {
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output aria-label="Dashboard location">{pathname + search + hash}</output>
      <button type="button" onClick={() => navigate(-1)}>
        Router back
      </button>
    </>
  );
}

function openPhoneSettings(
  url: string,
  {
    pendingChatDrafts,
    nativeClose = false,
    reply,
  }: {
    pendingChatDrafts?: Promise<void>;
    nativeClose?: boolean;
    reply?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;
  } = {},
) {
  rs.spyOn(navigator, "userAgent", "get").mockReturnValue(
    nativeClose ? "WebView RomeiOS/1 RomeSettings/1" : "WebView RomeiOS/1",
  );
  window.history.replaceState(null, "", url);
  prepareSettingsPrerender();
  let settings = { guardianLanguage: "en", guardianLanguageSource: "explicit" };
  const fetch = rs.fn((url: string, init?: RequestInit) => {
    const response = reply?.(url, init);
    if (response) return Promise.resolve(response);
    if (url === "/api/settings") {
      if (init?.method === "PUT") settings = { ...settings, ...JSON.parse(String(init.body)) };
      return Promise.resolve(Response.json(settings));
    }
    return Promise.resolve(Response.json({}));
  });
  rs.stubGlobal("fetch", fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[window.location.pathname + window.location.search]}>
        <DashboardLocation />
        <App pendingChatDrafts={pendingChatDrafts} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { fetch, client };
}

it("leaves the main Chat unread until standalone phone Settings closes", async () => {
  const { fetch } = openPhoneSettings("/settings/general");
  const close = await screen.findByRole("button", { name: "Close Settings" });
  expect(screen.queryByLabelText("Main Chat")).toBeNull();
  expect(fetch).not.toHaveBeenCalledWith(
    "/api/chat/sessions/concierge/read",
    expect.objectContaining({ method: "POST" }),
  );
  fireEvent.click(close);
  expect(await screen.findByLabelText("Main Chat")).toBeTruthy();
  expect(fetch).toHaveBeenCalledWith(
    "/api/chat/sessions/concierge/read",
    expect.objectContaining({ method: "POST" }),
  );
});

it("keeps the prepared native route's sidebar flag through a redirect and closes to Chat", async () => {
  const { fetch } = openPhoneSettings("/settings/general?romePrerender=1");
  await screen.findByLabelText("Settings section");
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent("rome:host-navigate", {
        detail: {
          path: "/settings/connections/app-keys?hideSidebar=1",
          replace: true,
          settingsNavigationId: "prepared-link",
        },
      }),
    );
  });
  expect(screen.getByLabelText("Settings section").textContent).toBe("/settings/advanced");
  act(() => window.dispatchEvent(new Event("rome:settings-open")));
  expect(screen.queryByLabelText("Main Chat")).toBeNull();
  expect(fetch).not.toHaveBeenCalledWith(
    "/api/chat/sessions/concierge/read",
    expect.objectContaining({ method: "POST" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));
  expect((await screen.findByLabelText("Main Chat")).textContent).toBe("?hideSidebar=1");
});

it.each([
  false,
  true,
])("saves the selected language when prepared Settings opens with a failed refresh=%s", async (failed) => {
  let reads = 0;
  const { fetch, client } = openPhoneSettings("/settings/general?romePrerender=1", {
    reply(url, init) {
      if (failed && url === "/api/settings" && init?.method !== "PUT" && ++reads === 1) {
        return Response.json({}, { status: 503 });
      }
    },
  });
  if (failed)
    client.setQueryData(["settings"], {
      guardianLanguage: "en",
      guardianLanguageSource: "explicit",
    });
  const select = await screen.findByRole("button", { name: "Select Chinese" });
  expect(fetch).not.toHaveBeenCalledWith(
    "/api/settings",
    expect.objectContaining({ method: "PUT" }),
  );
  act(() => window.dispatchEvent(new Event("rome:settings-open")));
  await waitFor(() =>
    expect(client.getQueryState(["settings"])?.status).toBe(failed ? "error" : "success"),
  );
  fireEvent.click(select);
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ guardianLanguage: "zh-CN", guardianLanguageSource: "explicit" }),
      }),
    ),
  );
  expect(screen.queryByLabelText("Main Chat")).toBeNull();
});

it("saves a language choice before the first settings read finishes", async () => {
  const original = { guardianLanguage: "en", guardianLanguageSource: "explicit" };
  const selected = { ...original, guardianLanguage: "zh-CN" };
  const stale = Promise.withResolvers<Response>();
  let saved = false;
  let staleSignal: AbortSignal | null | undefined;
  const { client, fetch } = openPhoneSettings("/settings/general?romePrerender=1", {
    reply(url, init) {
      if (url !== "/api/settings") return;
      if (init?.method === "PUT") saved = true;
      if (!saved) {
        staleSignal = init?.signal;
        return stale.promise;
      }
    },
  });
  const select = await screen.findByRole("button", { name: "Select Chinese" });
  await act(async () => window.dispatchEvent(new Event("rome:settings-open")));
  await waitFor(() => expect(staleSignal?.aborted).toBe(false));
  expect(client.getQueryData(["settings"])).toBeUndefined();

  fireEvent.click(select);
  await waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({ method: "PUT", body: JSON.stringify(selected) }),
    ),
  );
  await waitFor(() => expect(client.getQueryData(["settings"])).toEqual(selected));
  expect(staleSignal?.aborted).toBe(true);
  await act(async () => stale.resolve(Response.json(original)));
  expect(client.getQueryData(["settings"])).toEqual(selected);
  expect(i18n.resolvedLanguage).toBe("zh-CN");
});

it("rereads the settings map on reveal without invalidating Favors", async () => {
  const warmSettings = {
    agentName: "Before",
    guardianLanguage: "en",
    guardianLanguageSource: "explicit",
  };
  const latestSettings = { ...warmSettings, agentName: "After" };
  const warm = Promise.withResolvers<Response>();
  let reads = 0;
  let warmSignal: AbortSignal | null | undefined;
  const { client, fetch } = openPhoneSettings("/settings/general?romePrerender=1", {
    reply(url, init) {
      if (url !== "/api/settings") return;
      if (++reads === 1) {
        warmSignal = init?.signal;
        return warm.promise;
      }
      return Response.json(latestSettings);
    },
  });
  await screen.findByLabelText("Settings section");
  const initial = client
    .fetchQuery({
      queryKey: ["settings"],
      queryFn: ({ signal }) => fetchJson("/api/settings", { signal, fallback: "" }),
    })
    .catch(() => undefined);
  await waitFor(() => expect(reads).toBe(1));
  expect(client.getQueryData(["settings"])).toBeUndefined();
  const favorsKey = ["settings", "favors"];
  client.setQueryData(favorsKey, { balance: { available: 4 } });

  act(() => window.dispatchEvent(new Event("rome:settings-open")));

  await waitFor(() => expect(client.getQueryData(["settings"])).toEqual(latestSettings));
  expect(warmSignal?.aborted).toBe(true);
  await act(async () => warm.resolve(Response.json(warmSettings)));
  await initial;
  expect(client.getQueryData(["settings"])).toEqual(latestSettings);
  expect(client.getQueryState(favorsKey)?.isInvalidated).toBe(false);
  expect(fetch.mock.calls.filter(([url]) => url === "/api/settings")).toHaveLength(2);
  expect(screen.queryByLabelText("Main Chat")).toBeNull();
});

it("reads fresh AI status on returning to General after a native logout on Connections", async () => {
  const connected = { codex: { loggedIn: true } };
  const loggedOut = { codex: { loggedIn: false } };
  const stale = Promise.withResolvers<Response>();
  let reads = 0;
  const { client } = openPhoneSettings("/settings/general?romePrerender=1", {
    reply(url) {
      if (url !== "/api/ai-tools/status") return;
      reads++;
      if (reads === 2) return stale.promise;
      return Response.json(reads === 1 ? connected : loggedOut);
    },
  });
  await screen.findByLabelText("Settings section");
  expect(await readAiToolsStatus(client, { fresh: false })).toEqual(connected);
  const previous = readAiToolsStatus(client, { fresh: true });

  act(() => {
    window.dispatchEvent(new Event("rome:settings-open"));
    window.dispatchEvent(
      new CustomEvent("rome:host-navigate", { detail: { path: "/settings/connections" } }),
    );
  });
  expect(screen.getByLabelText("Settings section").textContent).toBe("/settings/connections");
  act(() => window.dispatchEvent(new Event("rome:ai-tools-changed")));
  stale.resolve(Response.json(connected));
  await previous;
  expect(reads).toBe(2);

  act(() =>
    window.dispatchEvent(
      new CustomEvent("rome:host-navigate", { detail: { path: "/settings/general" } }),
    ),
  );
  expect(screen.getByLabelText("Settings section").textContent).toBe("/settings/general");
  expect(await readAiToolsStatus(client, { fresh: false })).toEqual(loggedOut);
  expect(reads).toBe(3);
});

it("waits for the saved draft if prepared Settings closes before drafts load", async () => {
  rs.stubGlobal("indexedDB", new IDBFactory());
  forgetChatDraftsForTests();
  await loadChatDrafts();
  saveChatDraft("concierge", { text: "Pick this up tomorrow" }, currentAuthEpoch());
  await settleChatDraftWritesForTests();
  forgetChatDraftsForTests();
  const read = Promise.withResolvers<void>();
  const drafts = read.promise.then(loadChatDrafts);
  const { fetch } = openPhoneSettings("/settings/general?romePrerender=1", {
    pendingChatDrafts: drafts,
  });
  const close = await screen.findByRole("button", { name: "Close Settings" });
  act(() => window.dispatchEvent(new Event("rome:settings-open")));
  fireEvent.click(close);
  expect(screen.queryByLabelText("Main Chat")).toBeNull();
  expect(fetch).not.toHaveBeenCalledWith(
    "/api/chat/sessions/concierge/read",
    expect.objectContaining({ method: "POST" }),
  );
  await act(async () => {
    read.resolve();
    await drafts;
  });
  expect((await screen.findByLabelText("Message draft")).textContent).toBe("Pick this up tomorrow");
});

it.each(["direct", "prepared"])("hands a %s Settings close to the native sheet", async (mode) => {
  const url = mode === "prepared" ? "/settings/general?romePrerender=1" : "/settings/general";
  const { fetch } = openPhoneSettings(url, { nativeClose: true });
  const close = await screen.findByRole("button", { name: "Close Settings" });
  if (mode === "prepared") act(() => window.dispatchEvent(new Event("rome:settings-open")));
  fireEvent.click(close);
  expect(screen.queryByLabelText("Settings section")).toBeNull();
  expect(screen.getByLabelText("Dashboard location").textContent).toBe(
    "/settings/general#rome-close-settings",
  );
  expect(screen.queryByLabelText("Main Chat")).toBeNull();
  expect(fetch).not.toHaveBeenCalledWith(
    "/api/chat/sessions/concierge/read",
    expect.objectContaining({ method: "POST" }),
  );
});

const feishuRoute = "/settings/connections/feishu";
const platformUrl = "https://provider.example/connect";

function startedAccountSetup() {
  return Response.json({
    cid: "new-account",
    state: { status: "awaiting-redirect", url: platformUrl },
  });
}

async function startAddAccount(
  start: Response | Promise<Response>,
  {
    poll,
    cancelResponse,
    visitMemory = false,
  }: {
    poll?: () => Response;
    cancelResponse?: Promise<Response>;
    visitMemory?: boolean;
  } = {},
) {
  const cancel = rs.fn();
  const platformPage = rs.spyOn(window, "open").mockReturnValue({} as Window);
  const { fetch } = openPhoneSettings("/settings/general?romePrerender=1", {
    nativeClose: true,
    reply(url) {
      if (url === "/api/connections") {
        return Response.json({
          kinds: [kindOf("feishu", { accounts: [accountOf("one"), accountOf("two")] })],
          connections: [],
        });
      }
      if (url.endsWith("/start")) return start;
      if (url === "/api/setups/new-account") return poll?.();
      if (url === "/api/setups/new-account/cancel") {
        cancel(screen.getByLabelText("Dashboard location").textContent);
        return cancelResponse ?? Response.json({ state: { status: "cancelled" } });
      }
    },
  });
  await screen.findByLabelText("Settings section");
  act(() => {
    window.dispatchEvent(
      new CustomEvent("rome:host-navigate", {
        detail: { path: feishuRoute, replace: true, settingsNavigationId: "connection" },
      }),
    );
  });
  let add = await screen.findByRole("button", { name: "Add another account" });
  act(() => window.dispatchEvent(new Event("rome:settings-open")));
  if (visitMemory) {
    act(() =>
      window.dispatchEvent(
        new CustomEvent("rome:host-navigate", {
          detail: { path: "/memory/voice-terms.md" },
        }),
      ),
    );
    await screen.findByText("Memory");
    fireEvent.click(screen.getByRole("button", { name: "Router back" }));
    add = await screen.findByRole("button", { name: "Add another account" });
  }
  fireEvent.click(add);
  return { cancel, fetch, platformPage };
}

it.each([
  ["web", false],
  ["host", false],
  ["host", true],
] as const)("cancels a waiting add-account setup on %s dismissal (returned from Memory=%s)", async (source, visitMemory) => {
  const { cancel, fetch, platformPage } = await startAddAccount(startedAccountSetup(), {
    visitMemory,
  });
  await waitFor(() => expect(platformPage).toHaveBeenCalledWith(platformUrl, "_blank"));

  if (source === "web") fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));
  else {
    act(() => {
      window.dispatchEvent(new Event("rome:host-close-settings"));
      expect(cancel.mock.calls).toEqual([[feishuRoute]]);
    });
  }
  expect(cancel.mock.calls).toEqual([[feishuRoute]]);
  expect(fetch).toHaveBeenCalledWith(
    "/api/setups/new-account/cancel",
    expect.objectContaining({ method: "POST", keepalive: true }),
  );
  expect(screen.getByLabelText("Dashboard location").textContent).toBe(
    `${feishuRoute}#rome-close-settings`,
  );
  expect(screen.queryByLabelText("Main Chat")).toBeNull();
  expect(fetch).not.toHaveBeenCalledWith("/api/chat/sessions/concierge/read", expect.anything());
});

it("cancels the active add-account setup after a transient poll fails", async () => {
  const polled = Promise.withResolvers<void>();
  const { fetch, platformPage } = await startAddAccount(startedAccountSetup(), {
    poll() {
      polled.resolve();
      return new Response(null, { status: 503 });
    },
  });
  await waitFor(() => expect(platformPage).toHaveBeenCalledWith(platformUrl, "_blank"));
  await act(async () => polled.promise);
  expect(fetch).toHaveBeenCalledWith("/api/setups/new-account");

  act(() => window.dispatchEvent(new Event("rome:host-close-settings")));
  expect(fetch).toHaveBeenCalledWith(
    "/api/setups/new-account/cancel",
    expect.objectContaining({ method: "POST", keepalive: true }),
  );
});

it("keeps an explicit add-account cancellation alive through native dismissal", async () => {
  const pending = Promise.withResolvers<Response>();
  const { cancel, fetch } = await startAddAccount(startedAccountSetup(), {
    cancelResponse: pending.promise,
  });
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
  act(() => window.dispatchEvent(new Event("rome:host-close-settings")));

  expect(screen.getByLabelText("Dashboard location").textContent).toBe(
    `${feishuRoute}#rome-close-settings`,
  );
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(
    "/api/setups/new-account/cancel",
    expect.objectContaining({ method: "POST", keepalive: true }),
  );
  await act(async () => pending.resolve(Response.json({ state: { status: "cancelled" } })));
});

it.each([
  "web",
  "host",
])("cancels an add-account setup that answers during %s dismissal", async (source) => {
  const start = Promise.withResolvers<Response>();
  const { cancel, fetch, platformPage } = await startAddAccount(start.promise);

  if (source === "web") fireEvent.click(screen.getByRole("button", { name: "Close Settings" }));
  else act(() => window.dispatchEvent(new Event("rome:host-close-settings")));

  expect(screen.queryByRole("button", { name: "Close Settings" })).toBeNull();
  expect(screen.getByLabelText("Dashboard location").textContent).toBe(feishuRoute);
  expect(cancel).not.toHaveBeenCalled();

  await act(async () => start.resolve(startedAccountSetup()));

  expect(cancel.mock.calls).toEqual([[feishuRoute]]);
  expect(fetch).toHaveBeenCalledWith(
    "/api/setups/new-account/cancel",
    expect.objectContaining({ method: "POST", keepalive: true }),
  );
  expect(screen.getByLabelText("Dashboard location").textContent).toBe(
    `${feishuRoute}#rome-close-settings`,
  );
  expect(platformPage).not.toHaveBeenCalled();
});

it("acknowledges native dismissal when an add-account start stalls", async () => {
  const start = Promise.withResolvers<Response>();
  await startAddAccount(start.promise);
  rs.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

  try {
    act(() => window.dispatchEvent(new Event("rome:host-close-settings")));
    expect(screen.getByLabelText("Dashboard location").textContent).toBe(feishuRoute);
    act(() => rs.advanceTimersByTime(400));
    expect(screen.getByLabelText("Dashboard location").textContent).toBe(
      `${feishuRoute}#rome-close-settings`,
    );
  } finally {
    rs.useRealTimers();
    await act(async () => start.resolve(new Response(null, { status: 503 })));
  }
});
