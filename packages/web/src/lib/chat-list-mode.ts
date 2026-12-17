import type { ChatListLayout } from "@rome/api-types/chat-list-layout";
import { type ChatKind, isProjectChat, MAIN_CHAT_PATH } from "@/lib/chat-session";
import { isApplePlatform } from "@/lib/platform";
import { readStored, writeStored } from "@/lib/stored-preference";

/**
 * Which half of the chat list shows: ordinary chats grouped by project, or the
 * Concierge's main chat, topic chats and task chats.
 */
export type ChatListMode = "chat" | "concierge";

const MODE_STORAGE_KEY = "rome-chat-list-mode";
const LAST_CHAT_STORAGE_KEY = "rome-last-ordinary-chat";
const LAST_CONCIERGE_STORAGE_KEY = "rome-last-concierge-chat";

// Each tab keeps its own mode and last ordinary chat in memory, seeded from
// localStorage when the page loads. A tab writes localStorage so that a new tab
// or a reload starts from the last mode, and never reads it again: another
// tab's navigation must not change the list this tab shows.
const state: {
  mode: ChatListMode | null;
  lastChatId: string | null;
  lastConciergeId: string | null;
} = {
  mode: null,
  lastChatId: null,
  lastConciergeId: null,
};
const listeners = new Set<() => void>();

/** Seeds this tab's state from what the device stored, as a page load does. */
export function loadChatListModeFromStorage(): void {
  const mode = readStored(MODE_STORAGE_KEY);
  state.mode = mode === "chat" || mode === "concierge" ? mode : null;
  state.lastChatId = readStored(LAST_CHAT_STORAGE_KEY) || null;
  state.lastConciergeId = readStored(LAST_CONCIERGE_STORAGE_KEY) || null;
  for (const listener of listeners) listener();
}
if (typeof window !== "undefined") loadChatListModeFromStorage();

/** Calls `listener` when this tab's mode or last ordinary chat changes. */
export function subscribeChatListMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** This tab's mode, or null before the tab or its device has shown one. */
export function readChatListMode(): ChatListMode | null {
  return state.mode;
}

export function writeChatListMode(mode: ChatListMode): void {
  writeStored(MODE_STORAGE_KEY, mode);
  if (state.mode === mode) return;
  state.mode = mode;
  for (const listener of listeners) listener();
}

/** The ordinary chat last opened in this tab or, at load, on this device; null when none. */
export function readLastOrdinaryChatId(): string | null {
  return state.lastChatId;
}

export function writeLastOrdinaryChatId(id: string): void {
  writeStored(LAST_CHAT_STORAGE_KEY, id);
  if (state.lastChatId === id) return;
  state.lastChatId = id;
  for (const listener of listeners) listener();
}

/** The Concierge chat last opened in this tab or, at load, on this device (the main chat's id when that was it); null when none. */
export function readLastConciergeChatId(): string | null {
  return state.lastConciergeId;
}

export function writeLastConciergeChatId(id: string): void {
  writeStored(LAST_CONCIERGE_STORAGE_KEY, id);
  if (state.lastConciergeId === id) return;
  state.lastConciergeId = id;
  for (const listener of listeners) listener();
}

/**
 * The mode the chat list shows. Without a Concierge it is Chat, the only list
 * there is. With the `agent_only` layout it is Concierge. With `chat_and_agent`
 * it is the device's stored mode, else Chat. While the layout is still loading
 * (null) it is the stored mode, else Concierge, the default layout's.
 */
export function chatListModeOf({
  layout,
  conciergeAvailable,
  stored,
}: {
  layout: ChatListLayout | null;
  conciergeAvailable: boolean;
  stored: ChatListMode | null;
}): ChatListMode {
  if (!conciergeAvailable) return "chat";
  if (layout === "agent_only") return "concierge";
  return stored ?? (layout === null ? "concierge" : "chat");
}

/** The mode a chat of this kind belongs to. */
export function modeOfChatKind(kind: ChatKind): ChatListMode {
  return isProjectChat(kind) ? "chat" : "concierge";
}

export interface ChatRouteMode {
  mode: ChatListMode;
  /** Set when the route opens an ordinary chat, which the rail's Chat entry returns to. */
  ordinaryChatId?: string;
  /** Set when the route opens a Concierge chat, which the list's Agent switch returns to. */
  conciergeChatId?: string;
}

/**
 * The mode the open page asks for, or null when the page is not a chat or the
 * open chat's kind is not known yet. `kindOf` answers for a chat id, null
 * when the chat is not in any list the caller has.
 */
export function chatListModeForRoute({
  pathname,
  state,
  mainChatId,
  kindOf,
}: {
  pathname: string;
  state: unknown;
  mainChatId: string | null;
  kindOf: (id: string) => ChatKind | null;
}): ChatRouteMode | null {
  if (pathname === MAIN_CHAT_PATH) {
    return mainChatId ? { mode: "concierge", conciergeChatId: mainChatId } : { mode: "concierge" };
  }
  if (pathname === "/chat" || pathname === "/chat/") {
    // A blank chat has no kind yet: the new-topic entry says which it is.
    const topic =
      typeof state === "object" &&
      state !== null &&
      (state as { conciergeTopic?: unknown }).conciergeTopic === true;
    return { mode: topic ? "concierge" : "chat" };
  }
  const match = pathname.match(/^\/chat\/([^/?#]+)/);
  if (!match) return null;
  let id = match[1];
  try {
    id = decodeURIComponent(id);
  } catch {
    // An id that is not valid percent-encoding is its raw text.
  }
  if (id === mainChatId) return { mode: "concierge", conciergeChatId: id };
  const kind = kindOf(id);
  if (!kind) return null;
  const mode = modeOfChatKind(kind);
  return mode === "chat" ? { mode, ordinaryChatId: id } : { mode, conciergeChatId: id };
}

/**
 * The address the rail's Chat entry opens: `conciergeChatPath` in Concierge
 * mode, else the last ordinary chat. The home page passes no Concierge path,
 * so it opens the main chat.
 */
export function railChatHref(
  mode: ChatListMode,
  lastOrdinaryChatId: string | null,
  /** Whether that chat is still in the lists this tab has; true when no list is loaded to say. */
  lastOrdinaryChatExists: boolean,
  /** The Concierge chat to open in Concierge mode, by `useLastConciergeChatPath`. */
  conciergeChatPath: string = MAIN_CHAT_PATH,
): string {
  if (mode === "concierge") return conciergeChatPath;
  return lastOrdinaryChatId && lastOrdinaryChatExists
    ? `/chat/${encodeURIComponent(lastOrdinaryChatId)}`
    : "/chat";
}

/** What the New chat row shows beside its label, for the shortcut the shell listens for. */
export function newChatShortcutForPlatform(
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): string {
  return isApplePlatform(platform) ? "⌘ ⇧ O" : "Ctrl ⇧ O";
}

/**
 * Where a new chat opens in `mode`: an ordinary blank chat, or a blank topic
 * chat. Both create nothing until the first send.
 */
export function newChatTarget(
  mode: ChatListMode,
  search = "",
): { to: string; state?: { conciergeTopic: true } } {
  return mode === "concierge"
    ? { to: `/chat${search}`, state: { conciergeTopic: true } }
    : { to: `/chat${search}` };
}
