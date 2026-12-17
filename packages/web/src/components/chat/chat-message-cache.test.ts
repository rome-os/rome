import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import {
  CACHED_CHATS,
  cacheChatMessages,
  forgetCachedChatMessages,
  readCachedChatMessages,
} from "./chat-message-cache";

describe("chat message cache", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  it("keeps what each chat loaded, and drops the chat closed longest ago past the limit", () => {
    rs.useFakeTimers();
    const client = new QueryClient();
    for (let n = 0; n <= CACHED_CHATS; n += 1) {
      rs.advanceTimersByTime(1);
      cacheChatMessages(client, `chat-${n}`, { messages: [], olderCursor: `cursor-${n}` });
    }

    expect(readCachedChatMessages(client, "chat-0")).toBeUndefined();
    expect(readCachedChatMessages(client, "chat-1")).toEqual({
      messages: [],
      olderCursor: "cursor-1",
    });
    expect(readCachedChatMessages(client, `chat-${CACHED_CHATS}`)?.olderCursor).toBe(
      `cursor-${CACHED_CHATS}`,
    );
  });

  it("keeps a chat however long it was closed, and forgets it on request", () => {
    rs.useFakeTimers();
    const client = new QueryClient();
    cacheChatMessages(client, "chat", { messages: [], olderCursor: null });

    rs.advanceTimersByTime(24 * 60 * 60_000);
    expect(readCachedChatMessages(client, "chat")).toEqual({ messages: [], olderCursor: null });

    forgetCachedChatMessages(client, "chat");
    expect(readCachedChatMessages(client, "chat")).toBeUndefined();
  });
});
