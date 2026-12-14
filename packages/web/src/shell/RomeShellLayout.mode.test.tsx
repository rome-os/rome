// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import type { InitialEntry } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { readChatListMode, readLastOrdinaryChatId, writeChatListMode } from "@/lib/chat-list-mode";
import {
  LAST_CHAT_KEY,
  LAST_CONCIERGE_KEY,
  MODE_KEY,
  seedChatListMode,
} from "@/test/chat-list-mode";
import i18n, { getExplicitAppLanguage, selectAppLanguage } from "@/i18n";
import * as conciergeModule from "@/hooks/use-concierge" with { rstest: "importActual" };

// The chat list is not mounted: the shell alone keeps the mode with the open chat.
rs.mock("@/hooks/use-concierge", () => ({
  ...conciergeModule,
  useConciergeChat: () => ({ chatId: "concierge", loading: false, failed: false, retry: () => {} }),
}));
rs.mock("./RecentChats", () => ({ RecentChats: () => null }));
rs.mock("./AppGrid", () => ({ AppGrid: () => null }));
rs.mock("./DesktopTitlebar", () => ({ DesktopTitlebar: () => null }));
rs.mock("./ProfileMenu", () => ({ ProfileMenu: () => null }));
rs.mock("./use-chat-peek", () => ({
  useChatPeek: () => ({ tile: undefined, open: false, onEnter: () => {}, onLeave: () => {} }),
}));
rs.mock("../components/upgrade-countdown-banner", () => ({ UpgradeCountdownBanner: () => null }));
rs.mock("./UpgradeIndicator", () => ({ UpgradeIndicator: () => null }));
const settingsResult = rs.hoisted(() => ({
  data: {} as Record<string, unknown>,
  isSuccess: false,
  refetch: async () => {},
}));
rs.mock("@/hooks/use-settings", () => ({
  useSettings: () => settingsResult,
  useInvalidateSettings: () => () => Promise.resolve(),
}));
rs.mock("@/hooks/use-desktop", () => ({ useDesktop: () => false }));
const call = rs.hoisted(() => ({ ended: 0 }));
rs.mock("@/lib/voice-conversation/conversation", () => ({
  startVoiceConversation: (
    _chat: unknown,
    handlers: { onEnded(reason: string | null, unsent: string): void },
  ) => ({
    end: () => {
      call.ended += 1;
      handlers.onEnded(null, "");
    },
    setMuted: () => {},
    micLevel: () => 0,
    replyLevel: () => 0,
  }),
}));

import { SlotProvider } from "../components/slot";
import { RomeShellLayout } from "./RomeShellLayout";
import { resetVoiceCallForTests, startCall } from "@/lib/voice-conversation/call";

const CONCIERGE_AGENT = "core:concierge";
// What the server answers for each chat id, as `GET /api/chat/sessions/:id`.
const sessions: Record<string, Record<string, unknown>> = {
  topic: { id: "topic", agentName: CONCIERGE_AGENT },
  task: { id: "task", triggerKind: "concierge" },
  mine: { id: "mine" },
  fork: { id: "fork", parentSessionId: "mine" },
};
let fetched: string[] = [];

beforeEach(() => {
  settingsResult.data = {};
  settingsResult.isSuccess = false;
  fetched = [];
  rs.stubGlobal(
    "matchMedia",
    rs.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: rs.fn(),
      removeEventListener: rs.fn(),
    })),
  );
  rs.spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init) => {
    const url = String(input);
    fetched.push(url);
    const id = url.match(/^\/api\/chat\/sessions\/([^/?]+)$/)?.[1];
    if (id && sessions[id]) return Response.json(sessions[id]);
    if (url === "/api/settings" && init?.method === "PUT") return Response.json({ ok: true });
    return new Response("not found", { status: 404 });
  }) as typeof fetch);
});
afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
  localStorage.clear();
  seedChatListMode();
});

let go: (to: string | number) => void = () => {};
function Navigator() {
  go = useNavigate();
  return null;
}

function openShell(entry: InitialEntry, queryClient = new QueryClient()) {
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[entry]}>
        <SlotProvider>
          <Routes>
            <Route element={<RomeShellLayout />}>
              <Route path="*" element={<Navigator />} />
            </Route>
          </Routes>
        </SlotProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return queryClient;
}

describe("the shell keeps the chat list's mode with the open chat", () => {
  const cases: Array<[string, InitialEntry, "chat" | "concierge", string | null]> = [
    ["the main chat", "/message", "concierge", null],
    ["the main chat by its id", "/chat/concierge", "concierge", null],
    [
      "a blank topic chat",
      { pathname: "/chat", state: { conciergeTopic: true } },
      "concierge",
      null,
    ],
    ["a blank chat", "/chat", "chat", null],
    ["a topic chat", "/chat/topic", "concierge", null],
    ["a task chat", "/chat/task", "concierge", null],
    ["a common chat", "/chat/mine", "chat", "mine"],
    ["a fork chat", "/chat/fork", "chat", "fork"],
  ];
  it.each(cases)("opening %s, with no chat list loaded", async (_, entry, mode, last) => {
    // The other mode, so the route has to move it.
    seedChatListMode({ mode: mode === "chat" ? "concierge" : "chat" });
    openShell(entry);
    await waitFor(() => expect(localStorage.getItem(MODE_KEY)).toBe(mode));
    expect(readChatListMode()).toBe(mode);
    expect(readLastOrdinaryChatId()).toBe(last);
  });

  it("resolves a cold deep link through the chat's own session, and no other request", async () => {
    seedChatListMode({ mode: "chat" });
    openShell("/chat/task");
    expect(readChatListMode()).toBe("chat");
    await waitFor(() => expect(readChatListMode()).toBe("concierge"));
    expect(fetched).toEqual(["/api/chat/sessions/task"]);
  });

  it("remembers the last ordinary chat from a cold deep link, and not a Concierge chat", async () => {
    openShell("/chat/mine");
    await waitFor(() => expect(localStorage.getItem(LAST_CHAT_KEY)).toBe("mine"));
    act(() => go("/chat/topic"));
    await waitFor(() => expect(readChatListMode()).toBe("concierge"));
    expect(localStorage.getItem(LAST_CHAT_KEY)).toBe("mine");
  });

  it("remembers the last Concierge chat opened, the main chat's id for the main chat", async () => {
    openShell("/chat/topic");
    await waitFor(() => expect(localStorage.getItem(LAST_CONCIERGE_KEY)).toBe("topic"));
    act(() => go("/chat/mine"));
    await waitFor(() => expect(readChatListMode()).toBe("chat"));
    expect(localStorage.getItem(LAST_CONCIERGE_KEY)).toBe("topic");
    act(() => go("/message"));
    await waitFor(() => expect(localStorage.getItem(LAST_CONCIERGE_KEY)).toBe("concierge"));
  });

  it("asks nothing for a chat a loaded chat list holds", async () => {
    seedChatListMode({ mode: "chat" });
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      ["chat-sessions", "active", "mine"],
      [{ id: "listed-task", triggerKind: "concierge" }],
    );
    openShell("/chat/listed-task", queryClient);
    await waitFor(() => expect(readChatListMode()).toBe("concierge"));
    expect(fetched).toEqual([]);
  });

  it("asks nothing for a topic chat the Concierge's chat list holds", async () => {
    seedChatListMode({ mode: "chat" });
    const queryClient = new QueryClient();
    queryClient.setQueryData(["concierge-chats"], {
      chats: [{ id: "listed-topic", name: "Calendar", main: false, unread: 0 }],
    });
    openShell("/chat/listed-topic", queryClient);
    await waitFor(() => expect(readChatListMode()).toBe("concierge"));
    expect(fetched).toEqual([]);
  });

  it("keeps the mode when the open chat does not exist", async () => {
    seedChatListMode({ mode: "chat" });
    openShell("/chat/missing");
    await waitFor(() => expect(fetched).toEqual(["/api/chat/sessions/missing"]));
    await act(async () => {});
    expect(readChatListMode()).toBe("chat");
  });

  it("applies a navigation once: a switch made on the page stands", async () => {
    openShell("/chat/mine");
    await waitFor(() => expect(readChatListMode()).toBe("chat"));
    act(() => writeChatListMode("concierge"));
    await act(async () => {});
    expect(readChatListMode()).toBe("concierge");

    act(() => go("/chat/task"));
    await waitFor(() => expect(readChatListMode()).toBe("concierge"));
    act(() => go("/chat/fork"));
    await waitFor(() => expect(readChatListMode()).toBe("chat"));
  });

  it("applies the open chat's mode again when Back returns to it from another page", async () => {
    openShell("/chat/mine");
    await waitFor(() => expect(readChatListMode()).toBe("chat"));
    act(() => writeChatListMode("concierge"));
    act(() => go("/apps"));
    await act(async () => {});
    // The other page leaves the mode as the guardian set it.
    expect(readChatListMode()).toBe("concierge");

    act(() => go(-1));
    await waitFor(() => expect(readChatListMode()).toBe("chat"));
  });

  it("does not read another tab's change", async () => {
    seedChatListMode({ mode: "chat" });
    openShell("/chat/mine");
    await waitFor(() => expect(readChatListMode()).toBe("chat"));
    localStorage.setItem(MODE_KEY, "concierge");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: MODE_KEY, newValue: "concierge" }));
    });
    await act(async () => {});
    expect(readChatListMode()).toBe("chat");
  });
});

describe("desktop locale sync", () => {
  const explicitLanguageKey = "rome.lang.explicit";

  function expectLanguageWrite(language: string, source: "auto" | "explicit") {
    expect(fetch).toHaveBeenCalledWith(
      "/api/settings",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ guardianLanguage: language, guardianLanguageSource: source }),
      }),
    );
  }

  it("forwards the account preference even when the dashboard already uses it", async () => {
    await i18n.changeLanguage("en");
    const setAppLocale = rs.fn(async () => {});
    rs.stubGlobal("rome", { setAppLocale });
    settingsResult.data = { guardianLanguage: "en", guardianLanguageSource: "explicit" };
    settingsResult.isSuccess = true;
    openShell("/chat");
    expect(setAppLocale).toHaveBeenCalledExactlyOnceWith("en");

    settingsResult.data = { guardianLanguage: "zh-Hant" };
    act(() => go("/message"));
    expect(setAppLocale.mock.calls).toEqual([["en"], ["zh-Hant"]]);
    expect(i18n.resolvedLanguage).toBe("en");
  });

  it("still backfills a missing account preference in a browser", async () => {
    await i18n.changeLanguage("en");
    settingsResult.isSuccess = true;
    openShell("/chat");
    await waitFor(() => expectLanguageWrite("en", "auto"));
  });

  it("leaves the desktop on its system language until the user chooses a language", async () => {
    await i18n.changeLanguage("en");
    const setAppLocale = rs.fn(async () => {});
    rs.stubGlobal("rome", { setAppLocale });
    settingsResult.isSuccess = true;
    openShell("/chat");
    expect(setAppLocale).toHaveBeenCalledExactlyOnceWith(null);
    await waitFor(() => expectLanguageWrite("en", "auto"));

    act(() => selectAppLanguage("zh-CN"));
    expect(setAppLocale.mock.calls).toEqual([[null], ["zh-CN"]]);
    expect(i18n.resolvedLanguage).toBe("zh-CN");
    await waitFor(() => expectLanguageWrite("zh-CN", "explicit"));
  });

  it.each([
    ["no account language", {}],
    ["an automatic language", { guardianLanguage: "en", guardianLanguageSource: "auto" }],
    ["a legacy language", { guardianLanguage: "en" }],
  ] as const)("adopts a pre-login choice when the account has %s", async (_, settings) => {
    const setAppLocale = rs.fn(async () => {});
    rs.stubGlobal("rome", { setAppLocale });
    selectAppLanguage("zh-CN");
    expect(getExplicitAppLanguage()).toBe("zh-CN");
    settingsResult.data = settings;
    settingsResult.isSuccess = true;
    openShell("/chat");

    expect(setAppLocale.mock.calls).toEqual([["zh-CN"], ["zh-CN"]]);
    expect(i18n.resolvedLanguage).toBe("zh-CN");
    await waitFor(() => expectLanguageWrite("zh-CN", "explicit"));
    expect(getExplicitAppLanguage()).toBeNull();
  });

  it("clears a saved local choice while the account refetch is still pending", async () => {
    let finishRefetch!: () => void;
    const refetch = rs.spyOn(settingsResult, "refetch").mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishRefetch = resolve;
      }),
    );
    rs.stubGlobal("rome", { setAppLocale: rs.fn(async () => {}) });
    selectAppLanguage("zh-CN");
    settingsResult.isSuccess = true;
    openShell("/chat");

    await waitFor(() => expect(refetch).toHaveBeenCalledTimes(1));
    expectLanguageWrite("zh-CN", "explicit");
    expect(localStorage.getItem(explicitLanguageKey)).toBeNull();
    await act(async () => finishRefetch());
  });

  it("does not retry a failed language save after Desktop clears it on sign-out", async () => {
    rs.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 500 }));
    const setAppLocale = rs.fn(async () => {});
    rs.stubGlobal("rome", { setAppLocale });
    selectAppLanguage("zh-CN");
    settingsResult.isSuccess = true;
    openShell("/chat");
    await act(async () => {});

    expectLanguageWrite("zh-CN", "explicit");
    expect(localStorage.getItem(explicitLanguageKey)).toBe("zh-CN");

    // Desktop removes this key from the dashboard's storage before relaunching.
    localStorage.removeItem(explicitLanguageKey);
    cleanup();
    fetched = [];
    setAppLocale.mockClear();
    settingsResult.data = { guardianLanguage: "en", guardianLanguageSource: "auto" };
    openShell("/chat");

    expect(localStorage.getItem(explicitLanguageKey)).toBeNull();
    expect(setAppLocale).toHaveBeenCalledExactlyOnceWith(null);
    expect(i18n.resolvedLanguage).toBe("en");
    await act(async () => {});
    expect(fetched).not.toContain("/api/settings");
  });

  it.each([
    ["an automatic", { guardianLanguageSource: "auto" }],
    ["a source-less", {}],
  ])("moves %s zh-CN to zh-TW on a Traditional Chinese system", async (_, source) => {
    rs.spyOn(navigator, "language", "get").mockReturnValue("zh-TW");
    await i18n.changeLanguage("zh-CN");
    const setAppLocale = rs.fn(async () => {});
    rs.stubGlobal("rome", { setAppLocale });
    settingsResult.data = { guardianLanguage: "zh-CN", ...source };
    settingsResult.isSuccess = true;
    openShell("/chat");

    expect(setAppLocale).toHaveBeenCalledExactlyOnceWith(null);
    expect(i18n.resolvedLanguage).toBe("zh-TW");
    await waitFor(() => expectLanguageWrite("zh-TW", "auto"));
  });

  it("keeps a chosen zh-CN on a Traditional Chinese system", async () => {
    rs.spyOn(navigator, "language", "get").mockReturnValue("zh-TW");
    await i18n.changeLanguage("en");
    rs.stubGlobal("rome", { setAppLocale: rs.fn(async () => {}) });
    settingsResult.data = { guardianLanguage: "zh-CN", guardianLanguageSource: "explicit" };
    settingsResult.isSuccess = true;
    openShell("/chat");

    expect(i18n.resolvedLanguage).toBe("zh-CN");
    await act(async () => {});
    expect(fetched).not.toContain("/api/settings");
  });

  it("hydrates an explicit account choice over a pre-login choice without writing settings", async () => {
    const setAppLocale = rs.fn(async () => {});
    rs.stubGlobal("rome", { setAppLocale });
    selectAppLanguage("zh-CN");
    settingsResult.data = { guardianLanguage: "en", guardianLanguageSource: "explicit" };
    settingsResult.isSuccess = true;
    openShell("/chat");

    expect(setAppLocale.mock.calls).toEqual([["zh-CN"], ["en"]]);
    expect(i18n.resolvedLanguage).toBe("en");
    expect(getExplicitAppLanguage()).toBeNull();
    await act(async () => {});
    expect(fetched).not.toContain("/api/settings");
  });

  it.each([
    ["ja", "en"],
    ["zh-Hant", "zh-TW"],
  ])("leaves a %s Mac on its OS language with cached browser backfill %s", async (os, language) => {
    await i18n.changeLanguage(language === "en" ? "zh-CN" : "en");
    let locale = os;
    const setAppLocale = rs.fn(async (tag: string | null) => {
      locale = tag ?? os;
    });
    rs.stubGlobal("rome", { setAppLocale });
    settingsResult.data = { guardianLanguage: language, guardianLanguageSource: "auto" };
    settingsResult.isSuccess = true;
    openShell("/chat");

    expect(setAppLocale).toHaveBeenCalledExactlyOnceWith(null);
    expect(locale).toBe(os);
    expect(i18n.resolvedLanguage).toBe(language);
    await act(async () => {});
    expect(fetched).not.toContain("/api/settings");
  });

  it.each([
    ["ja-JP", "en", null],
    ["fr-CA", "en", null],
    ["zh-Hant", "zh-TW", null],
    ["zh-TW", "zh-TW", null],
    ["en-US", "en", null],
    ["zh-Hans", "zh-CN", null],
    ["en-US", "zh-CN", "zh-CN"],
    ["ja-JP", "zh-CN", "zh-CN"],
    ["zh-Hans", "en", "en"],
    ["zh-Hant", "en", "en"],
    ["zh-Hans", "zh-TW", "zh-TW"],
  ] as const)("syncs a source-less language %s / %s using the primary browser language", async (browser, language, desktop) => {
    rs.spyOn(navigator, "language", "get").mockReturnValue(browser);
    rs.spyOn(navigator, "languages", "get").mockReturnValue([
      browser,
      browser === "zh-Hant" ? "en-US" : "zh-Hant",
    ]);
    await i18n.changeLanguage(language === "en" ? "zh-CN" : "en");
    const setAppLocale = rs.fn(async () => {});
    rs.stubGlobal("rome", { setAppLocale });
    settingsResult.data = { guardianLanguage: language };
    settingsResult.isSuccess = true;
    openShell("/chat");

    expect(setAppLocale).toHaveBeenCalledExactlyOnceWith(desktop);
    expect(i18n.resolvedLanguage).toBe(language);
    await act(async () => {});
    expect(fetched).not.toContain("/api/settings");
  });
  it("keeps the last synced preference while account settings are unavailable", () => {
    const setAppLocale = rs.fn(async () => {});
    rs.stubGlobal("rome", { setAppLocale });
    openShell("/chat");
    expect(setAppLocale).not.toHaveBeenCalled();
  });
});

describe("a voice conversation and the shell", () => {
  afterEach(() => {
    resetVoiceCallForTests();
    call.ended = 0;
  });

  it("ends when the shell goes away, as for a full-page app or the sign-in page", () => {
    openShell("/apps");
    act(() => startCall({}, "topic"));
    expect(document.querySelector("[data-voice-conversation-return]")).toBeTruthy();
    expect(call.ended).toBe(0);
    cleanup();
    expect(call.ended).toBe(1);
  });
});
