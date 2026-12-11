import { describe, expect, it, rs } from "@rstest/core";
import { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import type { ConciergeChatDto } from "@rome/api-types/concierge";
import { CONCIERGE_CHATS_QUERY_KEY } from "@/hooks/use-concierge";
import { recountAfterTurn, trayChats } from "./desktop-tray";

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
    ]);
  });
});

describe("recountAfterTurn", () => {
  it("recounts only after a turn of a listed Concierge chat", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(CONCIERGE_CHATS_QUERY_KEY, {
      chats: [chat({ id: "main", main: true })],
    });
    const invalidate = rs.spyOn(queryClient, "invalidateQueries");
    recountAfterTurn(queryClient, "task-chat");
    expect(invalidate).not.toHaveBeenCalled();
    recountAfterTurn(queryClient, "main");
    expect(invalidate).toHaveBeenCalledWith({ queryKey: CONCIERGE_CHATS_QUERY_KEY });
  });
});
