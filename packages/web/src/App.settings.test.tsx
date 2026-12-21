// @rstest-environment jsdom
import { afterEach, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { type ReactNode, useEffect } from "react";
import { MemoryRouter, Outlet, useLocation } from "react-router-dom";
import { useChatDraft } from "@/components/chat/composer/use-chat-draft";
import { markSessionRead } from "@/lib/chat-api";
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
import App from "./App";

rs.mock("./lib/auth-state", () => ({
  useAuthStateSnapshot: () => ({ bootstrap: { phase: "ready" } }),
}));
rs.mock("./shell/AuthGate", () => ({
  AuthGate: ({ children }: { children: ReactNode }) => children,
}));
rs.mock("./shell/RomeShellLayout", () => ({ RomeShellLayout: Outlet }));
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
    const { pathname, hash } = useLocation();
    return (
      <>
        <output aria-label="Settings section">{pathname}</output>
        <output aria-label="Settings fragment">{hash}</output>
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

function openPhoneSettings(
  url: string,
  {
    pendingChatDrafts,
    nativeClose = false,
  }: { pendingChatDrafts?: Promise<void>; nativeClose?: boolean } = {},
) {
  rs.spyOn(navigator, "userAgent", "get").mockReturnValue(
    nativeClose ? "WebView RomeiOS/1 RomeSettings/1" : "WebView RomeiOS/1",
  );
  window.history.replaceState(null, "", url);
  prepareSettingsPrerender();
  let settings = { guardianLanguage: "en", guardianLanguageSource: "explicit" };
  const fetch = rs.fn((url: string, init?: RequestInit) => {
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

it("saves the selected language once prepared Settings is visible", async () => {
  const { fetch, client } = openPhoneSettings("/settings/general?romePrerender=1");
  const select = await screen.findByRole("button", { name: "Select Chinese" });
  expect(fetch).not.toHaveBeenCalledWith(
    "/api/settings",
    expect.objectContaining({ method: "PUT" }),
  );
  act(() => window.dispatchEvent(new Event("rome:settings-open")));
  await waitFor(() => expect(client.getQueryState(["settings"])?.status).toBe("success"));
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
  expect(screen.getByLabelText("Settings section").textContent).toBe("/settings/general");
  expect(screen.getByLabelText("Settings fragment").textContent).toBe("#rome-close-settings");
  expect(screen.queryByLabelText("Main Chat")).toBeNull();
  expect(fetch).not.toHaveBeenCalledWith(
    "/api/chat/sessions/concierge/read",
    expect.objectContaining({ method: "POST" }),
  );
});
