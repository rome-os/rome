import type { QueryClient } from "@tanstack/react-query";
import type { ChatMessage, ChatSession } from "@/lib/chat-types";

const CHAT_MESSAGES_KEY = "chat-messages";

/** What a chat's transcript drew when the chat was last closed. */
export interface CachedChat {
  /** The messages it had loaded, in the order the transcript draws them. */
  messages: ChatMessage[];
  /** The pin its last row named, or null when it had no such row. */
  pinnedModel: NonNullable<ChatSession["pinnedModel"]> | null;
}

/** How many chats keep their messages. Opening one more drops the one closed longest ago. */
export const CACHED_CHATS = 20;

function chatMessagesKey(chatId: string) {
  return [CHAT_MESSAGES_KEY, chatId] as const;
}

/**
 * What chat `chatId` drew when it was last closed. Opening it again draws this
 * at once, until what is read on open takes its place.
 */
export function readCachedChatMessages(
  client: QueryClient,
  chatId: string,
): CachedChat | undefined {
  return client.getQueryData<CachedChat>(chatMessagesKey(chatId));
}

/**
 * Keeps what chat `chatId` draws for its next opening. Kept until
 * {@link CACHED_CHATS} chats closed since push it out, not for a set time.
 */
export function cacheChatMessages(client: QueryClient, chatId: string, chat: CachedChat): void {
  client.setQueryDefaults([CHAT_MESSAGES_KEY], { gcTime: Number.POSITIVE_INFINITY });
  client.setQueryData<CachedChat>(chatMessagesKey(chatId), chat);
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
