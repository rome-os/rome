import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import {
  CACHED_CHATS,
  cacheChatMessages,
  forgetCachedChatMessages,
  readCachedChatMessages,
} from "./chat-message-cache";

const chat = (n: number) => ({ messages: [message(n)], pinnedModel: null });

const message = (n: number) => ({
  id: `m-${n}`,
  sessionId: "chat",
  turnId: null,
  role: "user" as const,
  content: `message ${n}`,
  createdAt: "2026-12-17T00:00:00.000Z",
});

describe("chat message cache", () => {
  afterEach(() => {
    rs.useRealTimers();
  });

  it("keeps what each chat loaded, and drops the chat closed longest ago past the limit", () => {
    rs.useFakeTimers();
    const client = new QueryClient();
    for (let n = 0; n <= CACHED_CHATS; n += 1) {
      rs.advanceTimersByTime(1);
      cacheChatMessages(client, `chat-${n}`, chat(n));
    }

    expect(readCachedChatMessages(client, "chat-0")).toBeUndefined();
    expect(readCachedChatMessages(client, "chat-1")).toEqual(chat(1));
    expect(readCachedChatMessages(client, `chat-${CACHED_CHATS}`)).toEqual(chat(CACHED_CHATS));
  });

  it("keeps a chat however long it was closed, and forgets it on request", () => {
    rs.useFakeTimers();
    const client = new QueryClient();
    cacheChatMessages(client, "chat", chat(1));

    rs.advanceTimersByTime(24 * 60 * 60_000);
    expect(readCachedChatMessages(client, "chat")).toEqual(chat(1));

    forgetCachedChatMessages(client, "chat");
    expect(readCachedChatMessages(client, "chat")).toBeUndefined();
  });
});
