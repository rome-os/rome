import type { ConciergeChatDto } from "@rome/api-types/concierge";
import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useConciergeChats } from "@/hooks/use-concierge";

/**
 * App chats: Concierge topic chats with one app, which opens beside them
 * (docs/domains/chats.md#app-chat). The dashboard opens an app's latest one,
 * or starts one, from the app's own page and from Chat with app.
 */

/** What a navigation to an app chat carries in its history state. */
export interface AppChatState {
  /** A blank topic chat, which its first send creates. */
  conciergeTopic?: true;
  /** The app the blank topic chat is with. */
  appChat?: string;
  /** Text the chat sends as its next message once it opens. */
  appChatSend?: string;
  /** The app's tab, so the blank chat opens with it beside it. */
  widgets?: Array<{ type: "app"; appId: string }>;
}

/** When a listed chat last had a message, in milliseconds; 0 when the server does not say. */
function activityOf(chat: ConciergeChatDto): number {
  const at = chat.activityAt ? Date.parse(chat.activityAt) : Number.NaN;
  return Number.isNaN(at) ? 0 : at;
}

/** App `appId`'s chats among `chats`, the one with the latest message first. */
export function appChatsOf(chats: readonly ConciergeChatDto[], appId: string): ConciergeChatDto[] {
  return chats
    .filter((chat) => !chat.main && chat.appId === appId)
    .sort((a, b) => activityOf(b) - activityOf(a));
}

/** The address of a new app chat with `appId`: a blank topic chat with the app beside it. */
export function newAppChatTarget(
  appId: string,
  send?: string,
): { to: string; state: AppChatState } {
  return {
    to: "/chat",
    state: {
      conciergeTopic: true,
      appChat: appId,
      widgets: [{ type: "app", appId }],
      ...(send ? { appChatSend: send } : {}),
    },
  };
}

/**
 * Where a message for app `appId` goes: chat `chatId`, or a new app chat when
 * it is null. `send` is the message, sent once the chat opens.
 */
export function appChatTarget(
  appId: string,
  chatId: string | null,
  send?: string,
): { to: string; state: AppChatState } {
  if (!chatId) return newAppChatTarget(appId, send);
  return {
    to: `/chat/${encodeURIComponent(chatId)}`,
    state: send ? { appChatSend: send } : {},
  };
}

/** Opens app `appId`'s latest app chat, or a new one when it has none. */
export function useOpenAppChat(): (appId: string) => void {
  const navigate = useNavigate();
  const chats = useConciergeChats();
  return useCallback(
    (appId: string) => {
      const target = appChatTarget(appId, appChatsOf(chats, appId)[0]?.id ?? null);
      navigate(target.to, { state: target.state });
    },
    [chats, navigate],
  );
}
