import type { ConciergeChatDto } from "@rome/api-types/concierge";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { openAppMainChat, refreshTopicChats } from "@/hooks/use-concierge";

/**
 * App chats: Concierge chats with one app, which opens beside them
 * (docs/domains/chats.md#app-chat). Each app has one app main chat per
 * person, which the app's chat button and every Chat with app open; another
 * app chat starts as a topic chat with the app picked.
 */

/** What a navigation to an app chat carries in its history state. */
export interface AppChatState {
  /** A blank topic chat, which its first send creates. */
  conciergeTopic?: true;
  /** The app the blank topic chat is with. */
  appChat?: string;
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

/** The address of a new app chat with `appId`: a blank topic chat with the app picked and beside it. */
export function newAppChatTarget(appId: string): { to: string; state: AppChatState } {
  return {
    to: "/chat",
    state: { conciergeTopic: true, appChat: appId, widgets: [{ type: "app", appId }] },
  };
}

/** The address of app main chat `chat`, with its app beside it at `page` when one is given. */
export function appMainChatTarget(
  chat: Pick<ConciergeChatDto, "id">,
  appId: string,
  page?: string,
): { to: string; state: AppChatState } {
  return {
    to: `/chat/${encodeURIComponent(chat.id)}`,
    state: { widgets: [appTabAt(appId, page)] },
  };
}

/**
 * Opens app `appId`'s app main chat, which the server makes on its first
 * open, with the app beside it: at `page`, an address of the app's own page,
 * when one is given, as from the app's chat button.
 */
export function useOpenAppChat(): (appId: string, page?: string) => void {
  const { t } = useTranslation("apps");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  return useCallback(
    (appId: string, page?: string) => {
      void openAppMainChat(appId).then(
        (chat) => {
          void refreshTopicChats(queryClient);
          const target = appMainChatTarget(chat, appId, page);
          navigate(target.to, { state: target.state });
        },
        () => toast.error(t("appChat.openFailed")),
      );
    },
    [navigate, queryClient, t],
  );
}
