import type { ConciergeChatDto } from "@rome/api-types/concierge";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import type { DraftComment } from "@/components/chat/reply/reply-draft";
import {
  listConciergeChatInCache,
  openAppMainChat,
  refreshTopicChats,
} from "@/hooks/use-concierge";
import {
  chatDraftsRead,
  currentAuthEpoch,
  loadChatDraft,
  saveChatDraft,
} from "./chat-draft-storage";
import { randomUUID } from "./random-uuid";
import { emitSessionsChanged } from "./session-events";

/**
 * App chats: Concierge chats with one app, which opens beside them
 * (docs/domains/chats.md#app-chat). Each app has one app main chat per
 * person, which the app's chat button and every Chat with app open; another
 * app chat starts as a topic chat with the app chosen on its blank page.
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
 * (`/apps/<appId>/<route>?<params>`, or the same under `/full`, the app's
 * own page outside the dashboard). Any other address, or none, opens the
 * app's home page.
 */
export function appTabAt(appId: string, page?: string): AppTab {
  const tab: AppTab = { type: "app", appId };
  if (!page) return tab;
  const home = `/apps/${encodeURIComponent(appId)}`;
  try {
    const url = new URL(page, "http://rome.invalid");
    const path = url.pathname.replace(/^\/full(?=\/apps\/)/, "");
    if (path !== home && !path.startsWith(`${home}/`)) return tab;
    const route = path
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
 * Puts `comment` after the comments in chat `chatId`'s draft, so its composer
 * opens with it (docs/domains/chats.md#draft). It waits until the stored
 * drafts are read, so the comment joins the ones there rather than replacing
 * them, and answers false, adding nothing, when they cannot be read.
 */
async function addDraftComment(
  chatId: string,
  comment: Omit<DraftComment, "id">,
): Promise<boolean> {
  if (!(await chatDraftsRead())) return false;
  const comments = loadChatDraft(chatId)?.comments ?? [];
  saveChatDraft(
    chatId,
    { comments: [...comments, { ...comment, id: randomUUID() }] },
    currentAuthEpoch(),
  );
  return true;
}

/**
 * Opens app `appId`'s app main chat, which the server makes on its first
 * open, with the app beside it: at `page`, an address of the app's own page,
 * when one is given, as from the app's chat button. A `comment`, as Ask Rome
 * on the app's page makes, goes into the chat's draft first, and the chat
 * opens only once it is there. An archived chat is unarchived by the open.
 * Answers whether the chat opened.
 */
export function useOpenAppChat(): (
  appId: string,
  page?: string,
  comment?: Omit<DraftComment, "id">,
) => Promise<boolean> {
  const { t } = useTranslation("apps");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  return useCallback(
    (appId: string, page?: string, comment?: Omit<DraftComment, "id">) =>
      openAppMainChat(appId).then(
        async (chat) => {
          if (comment && !(await addDraftComment(chat.id, comment))) {
            toast.error(t("appChat.openFailed"));
            return false;
          }
          // Listed before the page opens, so it opens as the app's chat at once.
          listConciergeChatInCache(queryClient, chat);
          void refreshTopicChats(queryClient);
          // The open may have unarchived the chat, which may be the one on screen.
          emitSessionsChanged();
          const target = appMainChatTarget(chat, appId, page);
          navigate(target.to, { state: target.state });
          return true;
        },
        () => {
          toast.error(t("appChat.openFailed"));
          return false;
        },
      ),
    [navigate, queryClient, t],
  );
}
