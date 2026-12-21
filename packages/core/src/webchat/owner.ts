// Whose Concierge a chat is. Each person on the dashboard has their own
// Concierge (rome-os/rome#1478): the owner lives only on the Concierge chat,
// as every dashboard chat records it, and a chat with no owner is the
// guardian's. Everything else reaches its owner through the chat it reports to.

import { CONCIERGE_CHAT_ID } from "@rome/api-types/concierge";

/** An owner, as a dashboard chat records it: "guardian" or "visitor:<account>". */
export type ConciergeOwner = string;

export const GUARDIAN_OWNER: ConciergeOwner = "guardian";

/** A chat's owner: the one it records, the guardian when it records none. */
export function ownerOf(chat: { ownerKey?: string | null }): ConciergeOwner {
  return chat.ownerKey || GUARDIAN_OWNER;
}

/**
 * Whose Concierge a chat's work is for: its owner's, but the guardian's for a
 * chat on a connection, whoever keeps it there. The person who keeps such a
 * chat lists it and changes its settings; what is followed, scheduled or
 * recovered in it stays the guardian's (docs/domains/chats.md#chat-on-a-connection).
 */
export function conciergeOwnerOf(chat: {
  ownerKey?: string | null;
  type?: string | null;
  chatPlatform?: string | null;
}): ConciergeOwner {
  return isChatOnConnection(chat) ? GUARDIAN_OWNER : ownerOf(chat);
}

/** Whether a chat is on a connection, such as Slack, rather than on the dashboard. */
export function isChatOnConnection(chat: {
  type?: string | null;
  chatPlatform?: string | null;
}): boolean {
  // A dashboard chat is stored as a channel row on the webchat platform,
  // which a read through `withSessionKind` reports as `webchat`.
  return chat.type === "channel" && chat.chatPlatform !== "webchat";
}

/** Whose Concierge chat `chatId`'s work is for ({@link conciergeOwnerOf}), or null when there is no such chat. */
export async function ownerOfChat(
  getSession: (
    id: string,
  ) => Promise<
    | { ownerKey?: string | null; type?: string | null; chatPlatform?: string | null }
    | null
    | undefined
  >,
  chatId: string,
): Promise<ConciergeOwner | null> {
  const chat = await getSession(chatId);
  return chat ? conciergeOwnerOf(chat) : null;
}

/** How a chat a row reports to is stored: null for the guardian's main chat. */
export function storedChatId(chatId: string): string | null {
  return chatId === CONCIERGE_CHAT_ID ? null : chatId;
}
