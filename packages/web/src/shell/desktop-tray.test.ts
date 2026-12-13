import { describe, expect, it, rs } from "@rstest/core";
import { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import type { ConciergeChatDto } from "@rome/api-types/concierge";
import { CONCIERGE_CHATS_QUERY_KEY } from "@/hooks/use-concierge";
import { CONCIERGE_AGENT_ID, TASK_CHAT_TRIGGER_KIND } from "@/lib/chat-session";
import { recountAfterTurn, recountTrayChats, trayChats } from "./desktop-tray";

const t = ((key: string) => key) as TFunction<"common">;

function chat(fields: Partial<ConciergeChatDto> & Pick<ConciergeChatDto, "id">): ConciergeChatDto {
  return { name: "", main: false, unread: 0, ...fields };
}

describe("trayChats", () => {
  it("names each chat as the chat list does", () => {
    expect(
      trayChats(
        [
          chat({ id: "main", name: "", main: true, unread: 3 }),
          chat({ id: "blank" }),
          chat({ id: "topic", name: "Rome dev", pinnedAt: "2026-12-01T00:00:00Z" }),
          chat({
            id: "app",
            name: "Draft",
            appId: "@ray/notes",
            activityAt: "2026-12-02T00:00:00Z",
          }),
          chat({ id: "app-main", name: "Old name", appId: "@ray/notes", appMain: true }),
        ],
        [{ id: "@ray/notes", displayName: "Notes" }],
        t,
      ),
    ).toEqual([
      {
        id: "main",
        name: "recentChats.mainChat",
        main: true,
        unread: 3,
        pinnedAt: null,
        activityAt: null,
      },
      {
        id: "blank",
        name: "recentChats.newChat",
        main: false,
        unread: 0,
        pinnedAt: null,
        activityAt: null,
      },
      {
        id: "topic",
        name: "Rome dev",
        main: false,
        unread: 0,
        pinnedAt: "2026-12-01T00:00:00Z",
        activityAt: null,
      },
      {
        id: "app",
        name: "Notes · Draft",
        main: false,
        unread: 0,
        pinnedAt: null,
        activityAt: "2026-12-02T00:00:00Z",
      },
      // An app main chat goes by its app as it is named now.
      {
        id: "app-main",
        name: "Notes",
        main: false,
        unread: 0,
        pinnedAt: null,
        activityAt: null,
      },
    ]);
  });
});

describe("recountAfterTurn", () => {
  function client(chats: ConciergeChatDto[], sessions: unknown[] = []) {
    const queryClient = new QueryClient();
    queryClient.setQueryData(CONCIERGE_CHATS_QUERY_KEY, { chats });
    // The chat list's cache, as `findCachedChatSession` reads it.
    queryClient.setQueryData(["chat-sessions", "active"], sessions);
    const invalidate = rs.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
    return { queryClient, invalidate };
  }

  it("recounts after a turn of a listed Concierge chat", () => {
    const { queryClient, invalidate } = client([chat({ id: "main", main: true })]);
    recountAfterTurn(queryClient, "main", new Set());
    expect(invalidate).toHaveBeenCalledWith({ queryKey: CONCIERGE_CHATS_QUERY_KEY });
  });

  it("skips a chat the chat list knows as a task or project chat", () => {
    const { queryClient, invalidate } = client(
      [chat({ id: "main", main: true })],
      [
        { id: "task", agentName: CONCIERGE_AGENT_ID, triggerKind: TASK_CHAT_TRIGGER_KIND },
        { id: "project", agentName: "main", triggerKind: null },
      ],
    );
    recountAfterTurn(queryClient, "task", new Set());
    recountAfterTurn(queryClient, "project", new Set());
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("recounts once for a chat it does not know, such as a topic chat just started", async () => {
    const { queryClient, invalidate } = client([chat({ id: "main", main: true })]);
    const absent = new Set<string>();
    recountAfterTurn(queryClient, "new-topic", absent);
    expect(invalidate).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    // The recount did not list it, so its later turns read nothing again.
    expect(absent.has("new-topic")).toBe(true);
    recountAfterTurn(queryClient, "new-topic", absent);
    expect(invalidate).toHaveBeenCalledTimes(1);
  });
});

describe("recountTrayChats", () => {
  it("reads the counts again, as after the live events reconnect", () => {
    const queryClient = new QueryClient();
    const invalidate = rs.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined);
    recountTrayChats(queryClient);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: CONCIERGE_CHATS_QUERY_KEY });
  });
});
