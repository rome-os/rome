// @rstest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, rs } from "@rstest/core";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { ChatListLayout } from "@rome/api-types/chat-list-layout";
import {
  LAST_CHAT_KEY,
  MODE_KEY,
  seedChatListMode,
  withChatListLayout,
} from "@/test/chat-list-mode";
import i18n from "@/i18n";
import { deleteSession } from "@/lib/chat-api";
import { AppGrid, STORAGE_KEY } from "./AppGrid";

const SESSIONS_KEY = ["chat-sessions", "active", "mine"];

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

beforeEach(() => {
  rs.stubGlobal(
    "fetch",
    rs.fn(async () => new Response(JSON.stringify({ apps: [], upgradable: [] }))),
  );
  localStorage.setItem(STORAGE_KEY, JSON.stringify([]));
});

afterEach(() => {
  cleanup();
  rs.unstubAllGlobals();
  localStorage.clear();
  seedChatListMode();
});

function mountRail(
  sessions?: Array<{ id: string }>,
  key: readonly string[] = SESSIONS_KEY,
  layout: ChatListLayout = "chat_and_agent",
) {
  const queryClient = withChatListLayout(
    layout,
    new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  if (sessions) queryClient.setQueryData(key, sessions);
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/settings"]}>
        <AppGrid />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { queryClient, tile: () => screen.getByRole("link", { name: "Chat" }) };
}

function chatTile(sessions?: Array<{ id: string }>) {
  return mountRail(sessions).tile();
}

describe("the rail's Chat entry", () => {
  it("opens the main chat in Concierge mode when no Concierge chat was opened", () => {
    seedChatListMode({ mode: "concierge", lastChat: "mine" });
    expect(chatTile().getAttribute("href")).toBe("/message");
  });

  describe("in Concierge mode", () => {
    const TOPIC = { id: "topic-1", agentName: "core:concierge" };

    it("goes back to the Concierge chat last opened while the lists still hold it", () => {
      seedChatListMode({ mode: "concierge", lastConcierge: "topic-1" });
      expect(chatTile([TOPIC]).getAttribute("href")).toBe("/chat/topic-1");
    });

    it("goes back to it on a Rome with Agent only, whatever chat came before", () => {
      seedChatListMode({ mode: "chat", lastChat: "mine", lastConcierge: "topic-1" });
      expect(
        mountRail([TOPIC, { id: "mine" }], SESSIONS_KEY, "agent_only")
          .tile()
          .getAttribute("href"),
      ).toBe("/chat/topic-1");
    });

    it("goes back to a topic chat only the Concierge's own list holds", () => {
      seedChatListMode({ mode: "concierge", lastConcierge: "topic-1" });
      const { queryClient, tile } = mountRail([{ id: "other" }]);
      act(() =>
        queryClient.setQueryData(["concierge-chats", "active", "all"], {
          chats: [{ id: "topic-1", name: "Calendar", main: false, unread: 0 }],
        }),
      );
      expect(tile().getAttribute("href")).toBe("/chat/topic-1");
    });

    it("goes back to it when no list is loaded to say it is gone", () => {
      seedChatListMode({ mode: "concierge", lastConcierge: "topic-1" });
      expect(chatTile().getAttribute("href")).toBe("/chat/topic-1");
    });

    it("opens the main chat when it was the main chat", async () => {
      seedChatListMode({ mode: "concierge", lastConcierge: "concierge" });
      const { queryClient, tile } = mountRail([{ id: "concierge" }]);
      act(() => queryClient.setQueryData(["concierge-session"], { id: "concierge", unread: 0 }));
      await waitFor(() => expect(tile().getAttribute("href")).toBe("/message"));
    });

    it("opens the main chat once the remembered chat is gone from the lists", () => {
      seedChatListMode({ mode: "concierge", lastConcierge: "topic-1" });
      const { queryClient, tile } = mountRail([TOPIC, { id: "other" }]);
      expect(tile().getAttribute("href")).toBe("/chat/topic-1");

      act(() => queryClient.setQueryData(SESSIONS_KEY, [{ id: "other" }]));

      expect(tile().getAttribute("href")).toBe("/message");
    });
  });

  it("opens a blank chat on a device that has not shown a mode", () => {
    expect(chatTile().getAttribute("href")).toBe("/chat");
  });

  it("opens the main chat on a Rome with Agent only, whatever the device stored", () => {
    seedChatListMode({ mode: "chat", lastChat: "mine" });
    expect(
      mountRail([{ id: "mine" }], SESSIONS_KEY, "agent_only")
        .tile()
        .getAttribute("href"),
    ).toBe("/message");
  });

  it("opens the last ordinary chat in Chat mode", () => {
    seedChatListMode({ mode: "chat", lastChat: "mine" });
    expect(chatTile().getAttribute("href")).toBe("/chat/mine");
  });

  it("opens a blank chat in Chat mode when there is no last chat", () => {
    seedChatListMode({ mode: "chat" });
    expect(chatTile().getAttribute("href")).toBe("/chat");
  });

  it("opens a blank chat once the last chat is gone from the lists this tab has", () => {
    seedChatListMode({ mode: "chat", lastChat: "deleted" });
    expect(chatTile([{ id: "other" }]).getAttribute("href")).toBe("/chat");
  });

  it("keeps the last chat while the lists still hold it", () => {
    seedChatListMode({ mode: "chat", lastChat: "mine" });
    expect(chatTile([{ id: "mine" }]).getAttribute("href")).toBe("/chat/mine");
  });

  it("opens a blank chat when the remembered chat leaves the lists after the rail mounted", () => {
    seedChatListMode({ mode: "chat", lastChat: "mine" });
    const { queryClient, tile } = mountRail([{ id: "mine" }, { id: "other" }]);
    expect(tile().getAttribute("href")).toBe("/chat/mine");

    act(() => queryClient.setQueryData(SESSIONS_KEY, [{ id: "other" }]));

    expect(tile().getAttribute("href")).toBe("/chat");
  });

  it("keeps the last chat when only the archived list is loaded, which does not hold an active chat", () => {
    seedChatListMode({ mode: "chat", lastChat: "mine" });
    const { tile } = mountRail([{ id: "old" }], ["chat-sessions", "archived", "mine"]);
    expect(tile().getAttribute("href")).toBe("/chat/mine");
  });

  describe("when the remembered chat is deleted", () => {
    const ALL_KEY = ["chat-sessions", "all", "default"];
    // A list the search dialog left behind, which nothing refetches while it is closed.
    const mountWithStaleAllList = () => {
      seedChatListMode({ mode: "chat", lastChat: "mine" });
      const rail = mountRail([{ id: "mine" }, { id: "other" }]);
      act(() => rail.queryClient.setQueryData(ALL_KEY, [{ id: "mine" }, { id: "other" }]));
      expect(rail.tile().getAttribute("href")).toBe("/chat/mine");
      return rail;
    };

    it("opens a blank chat, though a list that is not in use still holds it", async () => {
      const { queryClient, tile } = mountWithStaleAllList();

      await act(async () => deleteSession("mine"));

      expect(tile().getAttribute("href")).toBe("/chat");
      expect(queryClient.getQueryData<Array<{ id: string }>>(ALL_KEY)).toEqual([{ id: "other" }]);
    });

    it("keeps the chat when the delete did not go through", async () => {
      rs.stubGlobal(
        "fetch",
        rs.fn(async () => new Response("no", { status: 500 })),
      );
      const { tile } = mountWithStaleAllList();

      await act(async () => deleteSession("mine"));

      expect(tile().getAttribute("href")).toBe("/chat/mine");
    });
  });
});
