import type {
  ConciergeChatDto,
  ConciergeChatStartRequest,
  ConciergeChatsResponse,
  ConciergeChatWorkResponse,
  WorkingFolderInput,
} from "@rome/api-types/concierge";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { invalidateChatSessions } from "@/hooks/use-chat-sessions";
import { fetchJson } from "@/lib/fetch-json";
import { LIVE_QUERY_OPTIONS, patchQueries } from "@/lib/query-client";
import { useSettings } from "@/hooks/use-settings";
import { mainAgentDisplayName } from "@/lib/agent-name";

export { CONCIERGE_AGENT_ID } from "@/lib/chat-session";
/** The guardian's main Concierge chat's id. A visitor's main chat has its own, which the server answers. */
export const CONCIERGE_CHAT_ID = "concierge";
/** The Concierge chat and its unread count; invalidate it to recount. */
export const CONCIERGE_SESSION_QUERY_KEY = ["concierge-session"] as const;
/** The Concierge chats, main first, with their unread counts; invalidate it to recount. */
export const CONCIERGE_CHATS_QUERY_KEY = ["concierge-chats"] as const;
/** The server stops counting unread messages here; the badge reads 99+ at it. */
export const CONCIERGE_UNREAD_CAP = 100;

/** An unread count as every badge and pill shows it: 99+ at the server's cap. */
export function unreadLabel(count: number): string {
  return count >= CONCIERGE_UNREAD_CAP ? "99+" : String(count);
}

interface ConciergeSession {
  /** The signed-in person's main Concierge chat. */
  id: string;
  /** Agent messages since it was last read, at most {@link CONCIERGE_UNREAD_CAP}. */
  unread: number;
}

let timeZoneReported = false;

/**
 * Tells the server this browser's time zone once per page load, so a
 * visitor's briefs and quiet hours read in their own zone.
 */
function reportTimeZone(): void {
  if (timeZoneReported) return;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!timeZone) return;
  timeZoneReported = true;
  void fetchJson<void>("/api/concierge/timezone", {
    method: "PUT",
    json: { timeZone },
    fallback: "",
  }).catch(() => {
    timeZoneReported = false;
  });
}

const conciergeSessionQuery = {
  queryKey: CONCIERGE_SESSION_QUERY_KEY,
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    const session = await fetchJson<ConciergeSession>("/api/concierge/session", {
      signal,
      fallback: "",
    });
    reportTimeZone();
    return session;
  },
};

function useConciergeSession(enabled = true) {
  return useQuery({ ...conciergeSessionQuery, enabled, ...LIVE_QUERY_OPTIONS });
}

/**
 * The main Concierge chat's id when it is already loaded, else null. It never
 * asks the server, for a caller that only needs the id when it is there, and
 * can open `/chat/<id>`, which still reaches the chat, when it is not.
 */
export function loadedConciergeChatId(queryClient: QueryClient): string | null {
  return queryClient.getQueryData<ConciergeSession>(CONCIERGE_SESSION_QUERY_KEY)?.id ?? null;
}

/**
 * Resolves with the main Concierge chat's id once the server has created it,
 * joining a request already in flight and reusing a recent one. Rejects when
 * the server cannot.
 */
export async function ensureConciergeChat(queryClient: QueryClient): Promise<string> {
  return (await queryClient.fetchQuery({ ...conciergeSessionQuery, staleTime: 10_000 })).id;
}

export interface ConciergeChat {
  /** The signed-in person's main Concierge chat once it exists, else null: not loaded yet. `ensureConciergeChat` waits for it. */
  chatId: string | null;
  /** Whether the chat's creation is still in flight. */
  loading: boolean;
  /** Whether the first load failed, so there is no chat to show, such as when the Concierge is off. A failed refetch after a success is not a failure. */
  failed: boolean;
  /** Asks the server again after a failure. */
  retry: () => void;
}

/**
 * The signed-in person's main Concierge chat. The server creates it on the
 * first request, and asks again on every mount, which recreates a deleted chat.
 * With `enabled` false it only reads what is already loaded.
 */
export function useConciergeChat(enabled = true): ConciergeChat {
  const { data, isPending, isError, refetch } = useConciergeSession(enabled);
  // A failed refetch keeps the data it had, with an error status. The chat it
  // names still exists, so only a first load that failed counts as failed.
  return {
    chatId: data?.id ?? null,
    loading: isPending,
    failed: isError && data === undefined,
    retry: () => void refetch(),
  };
}

/**
 * What the dashboard calls the Concierge: the name the guardian gave their
 * agent, else the main agent's default name. A main Concierge chat shows it in
 * place of the session name the server stores.
 */
export function useConciergeName(): string {
  return mainAgentDisplayName(useSettings().data?.agentName);
}

/** The Concierge chat's id, or null while it is not loaded yet. */
export function useConciergeChatId(): string | null {
  return useConciergeChat().chatId;
}

/** How many agent messages the Concierge chat got since it was last read; 0 while `chatId` is null. */
export function useConciergeUnread(chatId: string | null): number {
  return useConciergeSession(chatId !== null).data?.unread ?? 0;
}

/**
 * The Concierge chats: the main chat first, then the topic chats, each with
 * its unread count. Empty while the list is loading. Like the chat list, it
 * stays cached for the tab's lifetime (`gcTime: Infinity`), so the sidebar's
 * topic chats show at once after a long time away from Chat. Events and the
 * sidebar's changes invalidate it; a mount refetches only past
 * {@link LIVE_QUERY_OPTIONS}' staleTime.
 */
export function useConciergeChats(): ConciergeChatDto[] {
  return useConciergeChatsQuery().data?.chats ?? [];
}

export function conciergeChatsQueryKey(
  status: "active" | "archived" | "all",
  scope: "mine" | "all",
) {
  if (status !== "active") return [...CONCIERGE_CHATS_QUERY_KEY, status, scope];
  return scope === "mine" ? CONCIERGE_CHATS_QUERY_KEY : [...CONCIERGE_CHATS_QUERY_KEY, scope];
}

/**
 * The query behind {@link useConciergeChats}, for a reader that tells a list
 * still loading (`data` undefined) from an empty one.
 */
export function useConciergeChatsQuery(scope: "mine" | "all" = "mine", enabled = true) {
  return useQuery({
    enabled,
    queryKey: conciergeChatsQueryKey("active", scope),
    queryFn: ({ signal }) =>
      fetchJson<ConciergeChatsResponse>(
        // The chats on connections are listed among the topic chats, which
        // this dashboard opens read-only (docs/domains/chats.md#chat-on-a-connection).
        scope === "mine"
          ? "/api/concierge/chats?includeChannelChats=1"
          : "/api/concierge/chats?scope=all&includeChannelChats=1",
        { signal, fallback: "" },
      ),
    ...LIVE_QUERY_OPTIONS,
    gcTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * The topic chats under the chat list's status filter, as the server lists
 * them: in list order, each marked when it is in Older
 * (docs/domains/chats.md#topic-chat) or Channels (docs/domains/chats.md#chat-list). Empty while the list is loading, except
 * that `all` shows the active list until its own arrives.
 * `active` reads the list {@link useConciergeChats} reads; `archived` and
 * `all` read one of their own, which the same invalidations refetch.
 */
export function useTopicChats(
  status: "active" | "archived" | "all",
  scope: "mine" | "all" = "mine",
): ConciergeChatDto[] {
  const active = useConciergeChatsQuery(scope);
  const other = useQuery({
    queryKey: [...CONCIERGE_CHATS_QUERY_KEY, status, scope],
    queryFn: ({ signal }) =>
      fetchJson<ConciergeChatsResponse>(
        `/api/concierge/chats?status=${status}&scope=${scope}&includeChannelChats=1`,
        {
          signal,
          fallback: "",
        },
      ),
    enabled: status !== "active",
    ...LIVE_QUERY_OPTIONS,
    gcTime: Number.POSITIVE_INFINITY,
  });
  // Until `all` is first read, the active list stands in for it.
  const data =
    status === "active"
      ? active.data
      : (other.data ?? (status === "all" ? active.data : undefined));
  const chats = data?.chats;
  return useMemo(() => (chats ?? []).filter((chat) => !chat.main), [chats]);
}

/**
 * Clears chat `id`'s unread count wherever this tab holds it: the main chat's
 * badge and the Concierge's chat list, whose unread total drops by the same
 * count until the server says the next one (docs/domains/chats.md#app-icon-badge).
 * A topic chat that was outside Older can belong in it once read, and only the
 * server decides that, so the chat lists are read again for such a chat alone.
 */
export async function markConciergeChatReadInCache(
  queryClient: QueryClient,
  id: string,
): Promise<void> {
  await patchQueries<ConciergeSession>(queryClient, CONCIERGE_SESSION_QUERY_KEY, (session) =>
    session?.id === id && session.unread !== 0 ? { ...session, unread: 0 } : session,
  );
  let mayTurnOlder = false;
  await patchQueries<ConciergeChatsResponse>(queryClient, CONCIERGE_CHATS_QUERY_KEY, (data) => {
    const read = data?.chats.find((chat) => chat.id === id && chat.unread !== 0);
    if (!data || !read) return data;
    if (!read.main && !read.pinnedAt && !read.older && !read.channels && !read.archived) {
      mayTurnOlder = true;
    }
    return {
      ...data,
      chats: data.chats.map((chat) => (chat.id === id ? { ...chat, unread: 0 } : chat)),
      ...(data.unreadTotal === undefined
        ? {}
        : { unreadTotal: Math.max(0, data.unreadTotal - read.unread) }),
    };
  });
  if (mayTurnOlder) void queryClient.invalidateQueries({ queryKey: CONCIERGE_CHATS_QUERY_KEY });
}

/**
 * Lists Concierge chat `chat` in this tab's chat list at once, as the server
 * answered it, so a page opened on it knows what it is before the list is read
 * again. A chat the list already holds stays as it is.
 */
export function listConciergeChatInCache(queryClient: QueryClient, chat: ConciergeChatDto): void {
  queryClient.setQueryData<ConciergeChatsResponse>(CONCIERGE_CHATS_QUERY_KEY, (data) => {
    const chats = data?.chats ?? [];
    if (chats.some((listed) => listed.id === chat.id)) return data;
    // Until the list is read again, where the newest unpinned chat goes:
    // after the main chat and the pinned ones.
    const at = chats.findIndex((listed) => !listed.main && !listed.pinnedAt);
    const index = at === -1 ? chats.length : at;
    return { ...data, chats: [...chats.slice(0, index), chat, ...chats.slice(index)] };
  });
}

/**
 * Refetches the Concierge's lists, which the topic chats' rows read, and the
 * chat list, which other views read a topic chat from. Call it after
 * anything that changes a topic chat.
 */
export function refreshTopicChats(queryClient: QueryClient): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: CONCIERGE_CHATS_QUERY_KEY }),
    invalidateChatSessions(queryClient),
  ]).then(() => undefined);
}

/** {@link refreshTopicChats} bound to this component's query client. */
export function useRefreshTopicChats(): () => void {
  const queryClient = useQueryClient();
  return useCallback(() => void refreshTopicChats(queryClient), [queryClient]);
}

/**
 * The follows and open tasks archiving or deleting topic chat `chatId` would
 * move or stop and, while it is archived, the follows its archive moved that
 * unarchiving it can move back. Throws when the server cannot answer.
 */
export function fetchConciergeChatWork(
  chatId: string,
  signal?: AbortSignal,
): Promise<ConciergeChatWorkResponse> {
  return fetchJson<ConciergeChatWorkResponse>(
    `/api/concierge/chats/${encodeURIComponent(chatId)}/follows-and-tasks`,
    { signal, fallback: "" },
  );
}

/**
 * The follows and open tasks deleting topic chat `chatId` would move or stop.
 * Read afresh each time `enabled` turns on; it errors when the server cannot
 * answer, and the caller then keeps the default, which moves them.
 */
export function useConciergeChatWork(chatId: string, enabled: boolean) {
  return useQuery({
    queryKey: ["concierge-chat-work", chatId],
    queryFn: ({ signal }) => fetchConciergeChatWork(chatId, signal),
    enabled,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

/**
 * Starts an untitled topic chat, which its first message names, with the
 * working folders its blank page picked, and answers it: an app chat with
 * `appId` when given (docs/domains/chats.md#app-chat).
 */
export async function startConciergeTopicChat(
  workingFolders: WorkingFolderInput[] = [],
  appId?: string,
): Promise<ConciergeChatDto> {
  const body: ConciergeChatStartRequest = {
    ...(workingFolders.length > 0 ? { workingFolders } : {}),
    ...(appId ? { appId } : {}),
  };
  return fetchJson<ConciergeChatDto>("/api/concierge/chats", {
    method: "POST",
    json: body,
    fallback: "",
  });
}

/**
 * Opens the caller's app main chat with app `appId`
 * (docs/domains/chats.md#app-main-chat): the one they have, unarchived if it
 * was archived, else a new one, which the server makes on this first open. Answers it.
 */
export async function openAppMainChat(appId: string): Promise<ConciergeChatDto> {
  const body: ConciergeChatStartRequest = { appId, main: true };
  return fetchJson<ConciergeChatDto>("/api/concierge/chats", {
    method: "POST",
    json: body,
    fallback: "",
  });
}
