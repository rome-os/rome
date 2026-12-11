// What the dashboard's chat list offers on this Rome, an instance setting read
// through `/api/settings`. The chat list's modes are in docs/domains/chats.md
// (Chat list).

/** The `/api/settings` key that holds the layout. */
export const CHAT_LIST_LAYOUT_SETTING_KEY = "chatListLayout";

/**
 * `chat_and_agent`: the list has both modes and the switch between them.
 * `agent_only`: the list is in Concierge mode, with no switch.
 */
export const CHAT_LIST_LAYOUTS = ["chat_and_agent", "agent_only"] as const;
export type ChatListLayout = (typeof CHAT_LIST_LAYOUTS)[number];

/**
 * The layout of a Rome that stores none. A Rome someone used before the
 * setting existed stores `chat_and_agent` (migration 0162), so this default
 * reaches only new ones.
 */
export const DEFAULT_CHAT_LIST_LAYOUT: ChatListLayout = "agent_only";

export function isChatListLayout(value: unknown): value is ChatListLayout {
  return (CHAT_LIST_LAYOUTS as readonly unknown[]).includes(value);
}

/** The layout a stored value means: the default for a missing or unknown one. */
export function chatListLayoutOf(value: unknown): ChatListLayout {
  return isChatListLayout(value) ? value : DEFAULT_CHAT_LIST_LAYOUT;
}
