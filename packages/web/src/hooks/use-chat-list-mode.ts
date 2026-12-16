import {
  CHAT_LIST_LAYOUT_SETTING_KEY,
  type ChatListLayout,
  chatListLayoutOf,
  DEFAULT_CHAT_LIST_LAYOUT,
} from "@rome/api-types/chat-list-layout";
import type { ConciergeChatsResponse } from "@rome/api-types/concierge";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { useLocation } from "react-router-dom";
import { findCachedChatSession, useChatSessionMayExist } from "@/hooks/use-chat-sessions";
import { CONCIERGE_CHATS_QUERY_KEY } from "@/hooks/use-concierge";
import { useSettings } from "@/hooks/use-settings";
import { getSession } from "@/lib/chat-api";
import {
  type ChatListMode,
  chatListModeForRoute,
  chatListModeOf,
  readChatListMode,
  readLastConciergeChatId,
  readLastOrdinaryChatId,
  subscribeChatListMode,
  writeChatListMode,
  writeLastConciergeChatId,
  writeLastOrdinaryChatId,
} from "@/lib/chat-list-mode";
import {
  activeSessionFromPath,
  type ChatKind,
  chatKind,
  chatPath,
  isChatPath,
  MAIN_CHAT_PATH,
} from "@/lib/chat-session";

/** The stored mode, or null on a device that has not shown one. */
export function useStoredChatListMode(): ChatListMode | null {
  return useSyncExternalStore(subscribeChatListMode, readChatListMode, () => null);
}

/** The Concierge chat last opened on this device (the main chat's id for the main chat), or null. */
export function useLastConciergeChatId(): string | null {
  return useSyncExternalStore(subscribeChatListMode, readLastConciergeChatId, () => null);
}

/**
 * Where Concierge mode returns to, for the rail's Chat entry and the list's
 * Agent switch: the Concierge chat last opened on this device, else the main
 * chat. The remembered chat is only a hint: one the lists this tab has loaded
 * show is gone, such as one deleted elsewhere, opens the main chat. When no
 * list is loaded to say, it opens the remembered chat. Never fetches.
 */
export function useLastConciergeChatPath(mainChatId: string | null): string {
  const queryClient = useQueryClient();
  const id = useLastConciergeChatId();
  // A topic chat the chat list does not hold can still be in the Concierge's
  // own list, such as one shown under another scope.
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient],
  );
  const inConciergeLists = useSyncExternalStore(
    subscribe,
    () => id !== null && conciergeListsHold(queryClient, id),
    () => false,
  );
  const mayExist = useChatSessionMayExist(id);
  if (id === null || !(inConciergeLists || mayExist)) return MAIN_CHAT_PATH;
  return chatPath(id, mainChatId);
}

function conciergeListsHold(queryClient: QueryClient, id: string): boolean {
  return queryClient
    .getQueriesData<ConciergeChatsResponse>({ queryKey: CONCIERGE_CHATS_QUERY_KEY })
    .some(([, data]) => data?.chats.some((chat) => chat.id === id) ?? false);
}

/** The ordinary chat last opened on this device, or null. */
export function useLastOrdinaryChatId(): string | null {
  return useSyncExternalStore(subscribeChatListMode, readLastOrdinaryChatId, () => null);
}

/**
 * Moves the mode to the open chat's, once per navigation, and keeps the last
 * ordinary chat. Call it once, from the shell, which stays mounted while the
 * chat list comes and goes: a second caller would apply the same navigation
 * again and undo a switch the guardian made since. A guardian's own switch
 * between navigations stands.
 *
 * The open chat's kind comes from the chat lists and the Concierge's chats
 * this tab has loaded, else from the chat's own session, so a deep link with no
 * list loaded, such as on a phone, still moves the mode. The mode stays as it
 * was until that kind is known.
 */
export function useChatListFollowsRoute(mainChatId: string | null): void {
  const location = useLocation();
  const queryClient = useQueryClient();
  const openId = activeSessionFromPath(location.pathname, mainChatId);
  const loadedKind = (id: string): ChatKind | null => {
    const session = findCachedChatSession(queryClient, id);
    if (session) return chatKind(session, mainChatId);
    const topics = queryClient.getQueryData<ConciergeChatsResponse>(CONCIERGE_CHATS_QUERY_KEY);
    return topics?.chats.some((chat) => chat.id === id) ? "topic" : null;
  };
  const known = openId !== null ? loadedKind(openId) : null;
  const { data: fetched } = useQuery({
    queryKey: ["chat-list-route-session", openId],
    queryFn: () => getSession(openId as string),
    // The open chat reads its session through `getSession` outside React Query,
    // so this read is separate unless the two overlap, and then `getSession`
    // joins them.
    enabled: openId !== null && openId !== mainChatId && known === null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  const route = chatListModeForRoute({
    pathname: location.pathname,
    state: location.state,
    mainChatId,
    kindOf: (id) =>
      id === openId ? (known ?? (fetched ? chatKind(fetched, mainChatId) : null)) : null,
  });
  const applied = useRef<string | null>(null);
  const routeKey = `${location.key}:${location.pathname}`;
  const mode = route?.mode;
  const ordinaryChatId = route?.ordinaryChatId;
  const conciergeChatId = route?.conciergeChatId;
  const onChatPage = isChatPath(location.pathname);
  useEffect(() => {
    // Leaving the chat pages forgets the last navigation, so Back to the same
    // history entry applies its mode again.
    if (!onChatPage) {
      applied.current = null;
      return;
    }
    if (!mode || applied.current === routeKey) return;
    applied.current = routeKey;
    writeChatListMode(mode);
    if (ordinaryChatId) writeLastOrdinaryChatId(ordinaryChatId);
  }, [mode, ordinaryChatId, routeKey, onChatPage]);
  // The Concierge chat last opened. Apart from the mode, because the main
  // chat's id can arrive after the navigation was applied.
  useEffect(() => {
    if (onChatPage && conciergeChatId) writeLastConciergeChatId(conciergeChatId);
  }, [conciergeChatId, routeKey, onChatPage]);
}

/**
 * What this Rome's chat list offers (`/api/settings`), or null while the
 * settings load. A failed load answers the default layout. With `enabled`
 * false it reads only what the cache holds.
 */
export function useChatListLayout(enabled = true): ChatListLayout | null {
  const { data, isError } = useSettings(enabled);
  if (data) return chatListLayoutOf(data[CHAT_LIST_LAYOUT_SETTING_KEY]);
  return isError ? DEFAULT_CHAT_LIST_LAYOUT : null;
}

/**
 * The mode for a caller that is not the chat list, such as the rail and the
 * new-chat shortcut, by {@link chatListModeOf}.
 */
export function useChatListModeForShell(conciergeAvailable: boolean): ChatListMode {
  const layout = useChatListLayout();
  const stored = useStoredChatListMode();
  return chatListModeOf({ layout, conciergeAvailable, stored });
}
