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
  /** The page of the app `appChatSend` was written on, which it is sent with. */
  appChatPage?: string;
  /** The app's tab, so the chat opens with it beside it, at that page when there is one. */
  widgets?: AppTab[];
}

/** An app's tab in a chat's side pane, at a page of the app. */
export interface AppTab {
  type: "app";
  appId: string;
  route?: string;
  params?: Record<string, string>;
}

/**
 * App `appId`'s tab at `page`, an address of the app's own page
 * (`/apps/<appId>/<route>?<params>`). Any other address, or none, opens the
 * app's home page.
 */
export function appTabAt(appId: string, page?: string): AppTab {
  const tab: AppTab = { type: "app", appId };
  if (!page) return tab;
  const home = `/apps/${encodeURIComponent(appId)}`;
  try {
    const url = new URL(page, "http://rome.invalid");
    if (url.pathname !== home && !url.pathname.startsWith(`${home}/`)) return tab;
    const route = url.pathname
      .slice(home.length)
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent)
      .join("/");
    const params = Object.fromEntries(url.searchParams);
    return {
      ...tab,
      ...(route ? { route } : {}),
      ...(Object.keys(params).length > 0 ? { params } : {}),
    };
  } catch {
    return tab;
  }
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

/** What a message handed over from page `page` of app `appId` carries. */
function handoff(appId: string, send?: string, page?: string): AppChatState {
  if (!send) return {};
  return {
    appChatSend: send,
    ...(page ? { appChatPage: page, widgets: [appTabAt(appId, page)] } : {}),
  };
}

/**
 * The address of a new app chat with `appId`: a blank topic chat with the app
 * beside it. `send` is a message it sends once it opens, written on `page`.
 */
export function newAppChatTarget(
  appId: string,
  send?: string,
  page?: string,
): { to: string; state: AppChatState } {
  return {
    to: "/chat",
    state: {
      conciergeTopic: true,
      appChat: appId,
      widgets: [{ type: "app", appId }],
      ...handoff(appId, send, page),
    },
  };
}

/**
 * Where a message for app `appId` goes: chat `chatId`, or a new app chat when
 * it is null. `send` is the message, sent once the chat opens, and `page` the
 * page of the app it was written on: the app's tab opens at it, and the
 * message is sent with it.
 */
export function appChatTarget(
  appId: string,
  chatId: string | null,
  send?: string,
  page?: string,
): { to: string; state: AppChatState } {
  if (!chatId) return newAppChatTarget(appId, send, page);
  return {
    to: `/chat/${encodeURIComponent(chatId)}`,
    state: handoff(appId, send, page),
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
