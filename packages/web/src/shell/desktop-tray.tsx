// Keeps the Mac app's menu bar icon in step with this Rome's Concierge chats.
// What the icon shows: docs/domains/chats.md#tray.

import type { ConciergeChatDto, ConciergeChatsResponse } from "@rome/api-types/concierge";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useAppsList } from "@/hooks/use-apps";
import { findCachedChatSession } from "@/hooks/use-chat-sessions";
import { CONCIERGE_CHATS_QUERY_KEY, useConciergeChats } from "@/hooks/use-concierge";
import { appDisplayName } from "@/lib/app-display-name";
import { chatKind } from "@/lib/chat-session";
import type { DesktopTrayBridge, DesktopTrayChat } from "@/lib/electron-shell";

/**
 * The chats as the icon lists them, named as the chat list names them: the
 * main chat as "Main chat", an untitled topic chat as a new chat, and an app
 * chat after its app.
 */
export function trayChats(
  chats: readonly ConciergeChatDto[],
  apps: Parameters<typeof appDisplayName>[1],
  t: TFunction<"common">,
): DesktopTrayChat[] {
  return chats.map((chat) => {
    const name = chat.main ? t("recentChats.mainChat") : chat.name || t("recentChats.newChat");
    return {
      id: chat.id,
      name: chat.appId ? `${appDisplayName(chat.appId, apps, chat.appId)} · ${name}` : name,
      main: chat.main,
      unread: chat.unread,
      pinnedAt: chat.pinnedAt ?? null,
      activityAt: chat.activityAt ?? null,
    };
  });
}

/**
 * Recounts the Concierge chats when a turn ends in one of them, since its
 * answer may be unread. The chat list recounts only while it shows, and the
 * icon needs the count whatever the window shows. A chat the list does not
 * hold yet may be a topic chat just started, so it recounts too, unless the
 * chat list knows it as another kind of chat or a recount already left it
 * out: `absent` remembers those, so their turns read nothing again.
 */
export function recountAfterTurn(
  queryClient: QueryClient,
  sessionId: string,
  absent: Set<string>,
): void {
  const listed = (data?: ConciergeChatsResponse) =>
    data?.chats.some((chat) => chat.id === sessionId) ?? false;
  if (listed(queryClient.getQueryData(CONCIERGE_CHATS_QUERY_KEY))) {
    void queryClient.invalidateQueries({ queryKey: CONCIERGE_CHATS_QUERY_KEY });
    return;
  }
  if (absent.has(sessionId)) return;
  const held = findCachedChatSession(queryClient, sessionId);
  if (held && chatKind(held) !== "topic") return;
  void queryClient.invalidateQueries({ queryKey: CONCIERGE_CHATS_QUERY_KEY }).then(() => {
    if (!listed(queryClient.getQueryData(CONCIERGE_CHATS_QUERY_KEY))) absent.add(sessionId);
  });
}

/** Recounts the Concierge chats, such as after the live events reconnect and may have missed turns. */
export function recountTrayChats(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: CONCIERGE_CHATS_QUERY_KEY });
}

/** Sends the Concierge chats to the menu bar icon each time they change. */
export function DesktopTraySync({ tray }: { tray: DesktopTrayBridge }) {
  const { t } = useTranslation("common");
  const chats = useConciergeChats();
  // The list is empty until it first loads, which would read as no chats.
  const loaded = useQueryClient().getQueryData(CONCIERGE_CHATS_QUERY_KEY) !== undefined;
  const { apps } = useAppsList();
  useEffect(() => {
    if (!loaded) return;
    tray.setChats(trayChats(chats, apps, t)).catch(() => {
      // The icon keeps what it had; the next change sends the list again.
    });
  }, [tray, loaded, chats, apps, t]);
  return null;
}
