// What kind a dashboard chat is (docs/domains/chats.md#chat-kind). Every
// reader of a chat's kind, the Concierge's lists and every client included,
// reads it from here, so a chat is never one kind in one place and another
// elsewhere.

import type { ChatKind } from "@rome/api-types/chat";
import { isConciergeChat, isTaskChat, isVisitorChat } from "../webchat/privacy.js";
import { isMainConciergeChat } from "./main-chat.js";

/**
 * The chat's kind, whoever owns it and whether or not it is archived: its
 * owner's main chat is `main` to every reader. `type` is the session's kind
 * as `sessionKindOf` reads it, `webchat` for a dashboard chat.
 */
export function chatKindOf(chat: {
  id: string;
  type?: string;
  agentName?: string | null;
  ownerKey?: string | null;
  triggerKind?: string | null;
  parentSessionId?: string | null;
}): ChatKind {
  // A conversation on a messaging platform reaches the dashboard only as a
  // chat on a connection, which lists among the topic chats whatever agent its
  // row recorded and whatever platform thread it sits in.
  if (chat.type === "channel") return "topic";
  if (isTaskChat(chat)) return "task";
  if (isVisitorChat(chat)) return "visitor";
  if (isMainConciergeChat(chat)) return "main";
  if (isConciergeChat(chat)) return "topic";
  return chat.parentSessionId ? "fork" : "common";
}
