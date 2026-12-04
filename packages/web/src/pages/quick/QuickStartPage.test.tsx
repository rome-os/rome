// @rstest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import i18n from "@/i18n";
import type { ChatSession } from "@/lib/chat-types";
import QuickStartPage from "./QuickStartPage";

const state = rs.hoisted(() => ({
  chats: [] as Array<{ id: string; name: string; main: boolean; unread: number }>,
  sessions: [] as unknown[],
  post: rs.fn(),
  refresh: rs.fn(),
}));
rs.mock("@/hooks/use-concierge", () => ({
  useConciergeChat: () => ({ chatId: "concierge", loading: false, failed: false, retry: () => {} }),
  useConciergeChats: () => state.chats,
  useConciergeName: () => "Milo",
  ensureConciergeChat: async () => "concierge",
  refreshTopicChats: state.refresh,
}));
rs.mock("@/hooks/use-chat-sessions", () => ({
  useChatSessions: () => ({ sessions: state.sessions }),
}));
rs.mock("@/lib/chat-api", () => ({ postSessionTurn: state.post }));

const NOW = Date.parse("2026-12-04T12:00:00Z");

function topic(id: string, name: string, hoursAgo: number, pinnedAt: string | null = null) {
  state.chats.push({ id, name, main: false, unread: 0 });
  state.sessions.push({
    id,
    name,
    agentName: "core:concierge",
    activityAt: new Date(NOW - hoursAgo * 3_600_000).toISOString(),
    createdAt: new Date(NOW - 100 * 3_600_000).toISOString(),
    pinnedAt,
    archivedAt: null,
  } satisfies Partial<ChatSession>);
}

const bridge = { sent: rs.fn(), close: rs.fn(), resize: rs.fn() };

/** The one message posted: its chat and its form fields. */
function sentTo(): [string, Record<string, FormDataEntryValue>] {
  expect(state.post).toHaveBeenCalledOnce();
  const [chatId, body] = state.post.mock.calls[0] as [string, FormData];
  return [chatId, Object.fromEntries(body.entries())];
}

function Location() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

function mount() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={["/quick"]}>
        <Routes>
          <Route path="/quick" element={<QuickStartPage />} />
          <Route path="*" element={null} />
        </Routes>
        <Location />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.getByRole("textbox", { name: "Ask Milo anything" });
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
beforeEach(() => {
  rs.spyOn(Date, "now").mockReturnValue(NOW);
  rs.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  state.post.mockResolvedValue({ ok: true, data: { turnId: "t" } });
  window.rome = { quickStart: bridge };
});
afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
  rs.unstubAllGlobals();
  rs.clearAllMocks();
  state.chats = [];
  state.sessions = [];
  Reflect.deleteProperty(window, "rome");
});

describe("QuickStartPage", () => {
  it("sends to the main chat on Enter, then has the Mac app open it", async () => {
    const user = userEvent.setup();
    const field = mount();
    expect(document.activeElement).toBe(field);
    await user.type(field, "Book a table for two{Enter}");
    expect(sentTo()).toEqual(["concierge", { text: "Book a table for two", priority: "now" }]);
    expect(bridge.sent).toHaveBeenCalledExactlyOnceWith(undefined);
    expect((field as HTMLTextAreaElement).value).toBe("");
  });

  it("picks a topic chat from the list Tab opens, pinned first, then the latest", async () => {
    topic("t-old", "Taxes", 50);
    topic("t-new", "Travel", 1);
    topic("t-pin", "Rome dev", 90, "2026-12-01T00:00:00Z");
    const user = userEvent.setup();
    const field = mount();
    await user.type(field, "Any news?");
    await user.keyboard("{Tab}");
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Main chat",
      "Rome dev",
      "Travel",
      "Taxes",
    ]);
    await user.keyboard("tra{Enter}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message in Travel" })).toBe(document.activeElement);
    await user.keyboard("{Enter}");
    expect(sentTo()).toEqual(["t-new", { text: "Any news?", priority: "now" }]);
    expect(bridge.sent).toHaveBeenCalledExactlyOnceWith("t-new");
  });

  it("starts on the main chat again each time the box opens, keeping the text", async () => {
    topic("t-new", "Travel", 1);
    const user = userEvent.setup();
    const field = mount();
    await user.type(field, "draft");
    await user.keyboard("{Tab}");
    await user.click(screen.getByRole("option", { name: "Travel" }));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    const reset = screen.getByRole("textbox", { name: "Ask Milo anything" });
    expect((reset as HTMLTextAreaElement).value).toBe("draft");
    expect(state.refresh).toHaveBeenCalled();
  });

  it("closes the list on Esc first, then the box", async () => {
    const user = userEvent.setup();
    mount();
    await user.keyboard("{Tab}");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(bridge.close).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(bridge.close).toHaveBeenCalledOnce();
  });

  it("leaves the Enter that confirms an input method's candidate alone", () => {
    const field = mount();
    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      keyCode: 229,
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    field.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);
    expect(state.post).not.toHaveBeenCalled();
  });

  it("keeps the text and says so when the message is not sent", async () => {
    state.post.mockResolvedValue({ ok: false, status: 503, message: "" });
    const user = userEvent.setup();
    const field = mount();
    await user.type(field, "hello{Enter}");
    expect(await screen.findByText("Couldn't send. Try again.")).toBeTruthy();
    expect((field as HTMLTextAreaElement).value).toBe("hello");
    expect(bridge.sent).not.toHaveBeenCalled();
  });

  it("opens the chat itself outside the Mac app", async () => {
    Reflect.deleteProperty(window, "rome");
    const user = userEvent.setup();
    const field = mount();
    await user.type(field, "hello{Enter}");
    expect(screen.getByTestId("location").textContent).toBe("/message");
  });
});
