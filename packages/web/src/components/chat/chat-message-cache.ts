import type { QueryClient } from "@tanstack/react-query";
import type { ChatMessage } from "@/lib/chat-types";

const CHAT_MESSAGES_KEY = "chat-messages";

/** How many chats keep their messages. Opening one more drops the one closed longest ago. */
export const CACHED_CHATS = 20;

function chatMessagesKey(chatId: string) {
  return [CHAT_MESSAGES_KEY, chatId] as const;
}

/**
 * The messages chat `chatId` had loaded when it was last closed, in the order
 * the transcript draws them. Opening it again draws these at once, until the
 * newest page read on open takes their place.
 */
export function readCachedChatMessages(
  client: QueryClient,
  chatId: string,
): ChatMessage[] | undefined {
  return client.getQueryData<ChatMessage[]>(chatMessagesKey(chatId));
}

/**
 * Keeps what chat `chatId` has loaded for its next opening. Kept until
 * {@link CACHED_CHATS} chats closed since push it out, not for a set time.
 */
export function cacheChatMessages(
  client: QueryClient,
  chatId: string,
  messages: ChatMessage[],
): void {
  client.setQueryDefaults([CHAT_MESSAGES_KEY], { gcTime: Number.POSITIVE_INFINITY });
  client.setQueryData<ChatMessage[]>(chatMessagesKey(chatId), messages);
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
