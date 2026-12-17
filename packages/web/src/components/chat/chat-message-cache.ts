import type { QueryClient } from "@tanstack/react-query";
import type { ChatMessage } from "@/lib/chat-types";

/**
 * What a chat had loaded when it was last closed: its messages, in the order
 * the transcript draws them, and where its older history starts (null when none
 * is left). Opening the chat again draws these at once, then the newest page
 * is read and merged in.
 */
export interface CachedChatMessages {
  messages: ChatMessage[];
  olderCursor: string | null;
}

const CHAT_MESSAGES_KEY = "chat-messages";

/** How many chats keep their messages. Opening one more drops the one closed longest ago. */
export const CACHED_CHATS = 20;

function chatMessagesKey(chatId: string) {
  return [CHAT_MESSAGES_KEY, chatId] as const;
}

export function readCachedChatMessages(
  client: QueryClient,
  chatId: string,
): CachedChatMessages | undefined {
  return client.getQueryData<CachedChatMessages>(chatMessagesKey(chatId));
}

/**
 * Keeps what chat `chatId` has loaded for its next opening. Kept until
 * {@link CACHED_CHATS} chats closed since push it out, not for a set time.
 */
export function cacheChatMessages(
  client: QueryClient,
  chatId: string,
  loaded: CachedChatMessages,
): void {
  client.setQueryDefaults([CHAT_MESSAGES_KEY], { gcTime: Number.POSITIVE_INFINITY });
  client.setQueryData<CachedChatMessages>(chatMessagesKey(chatId), loaded);
  const cached = client
    .getQueryCache()
    .findAll({ queryKey: [CHAT_MESSAGES_KEY] })
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
  for (const query of cached.slice(CACHED_CHATS))
    client.removeQueries({ queryKey: query.queryKey, exact: true });
}

/** Forgets what chat `chatId` had loaded, as when the chat is gone. */
export function forgetCachedChatMessages(client: QueryClient, chatId: string): void {
  client.removeQueries({ queryKey: chatMessagesKey(chatId), exact: true });
}
