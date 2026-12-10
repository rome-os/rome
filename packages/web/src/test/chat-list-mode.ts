import type { ChatListLayout } from "@rome/api-types/chat-list-layout";
import { QueryClient } from "@tanstack/react-query";
import { loadChatListModeFromStorage } from "@/lib/chat-list-mode";

/** What the chat list's mode and last ordinary chat are stored under. */
export const MODE_KEY = "rome-chat-list-mode";
export const LAST_CHAT_KEY = "rome-last-ordinary-chat";
export const LAST_CONCIERGE_KEY = "rome-last-concierge-chat";

/** Starts a tab on a device that stored these, as a page load reads them. Clear localStorage first to drop earlier ones. */
export function seedChatListMode(
  stored: { mode?: string; lastChat?: string; lastConcierge?: string } = {},
): void {
  if (stored.mode) localStorage.setItem(MODE_KEY, stored.mode);
  if (stored.lastChat) localStorage.setItem(LAST_CHAT_KEY, stored.lastChat);
  if (stored.lastConcierge) localStorage.setItem(LAST_CONCIERGE_KEY, stored.lastConcierge);
  loadChatListModeFromStorage();
}

/**
 * `client`, holding `/api/settings` with the chat list's layout as a fresh
 * read, so nothing asks the server for it.
 */
export function withChatListLayout(
  layout: ChatListLayout,
  client = new QueryClient(),
  settings: Record<string, unknown> = {},
): QueryClient {
  // Kept while nothing reads it, even by a client that drops unread queries at once.
  client.setQueryDefaults(["settings"], { gcTime: Number.POSITIVE_INFINITY });
  client.setQueryData(["settings"], { ...settings, chatListLayout: layout });
  return client;
}
