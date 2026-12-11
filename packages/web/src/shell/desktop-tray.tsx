// Keeps the Mac app's menu bar icon in step with this Rome's Concierge chats.
// What the icon shows: docs/domains/chats.md#tray.

import type { ConciergeChatDto, ConciergeChatsResponse } from "@rome/api-types/concierge";
import type { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useAppsList } from "@/hooks/use-apps";
import { CONCIERGE_CHATS_QUERY_KEY, useConciergeChats } from "@/hooks/use-concierge";
import { appDisplayName } from "@/lib/app-display-name";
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
 * icon needs the count whatever the window shows.
 */
export function recountAfterTurn(queryClient: QueryClient, sessionId: string): void {
  const listed = queryClient.getQueryData<ConciergeChatsResponse>(CONCIERGE_CHATS_QUERY_KEY);
  if (!listed?.chats.some((chat) => chat.id === sessionId)) return;
  void queryClient.invalidateQueries({ queryKey: CONCIERGE_CHATS_QUERY_KEY });
}

/** Sends the Concierge chats to the menu bar icon each time they change. */
export function DesktopTraySync({ tray }: { tray: DesktopTrayBridge }) {
  const { t } = useTranslation("common");
  const chats = useConciergeChats();
  const { apps } = useAppsList();
  useEffect(() => {
    tray.setChats(trayChats(chats, apps, t)).catch(() => {
      // The icon keeps what it had; the next change sends the list again.
    });
  }, [tray, chats, apps, t]);
  return null;
}
