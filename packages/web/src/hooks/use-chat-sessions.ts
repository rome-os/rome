import {
  hashKey,
  keepPreviousData,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  CHAT_SESSION_DELETED_EVENT,
  listSessions,
  readSession,
  type SessionScope,
  type SessionStatusFilter,
} from "@/lib/chat-api";
import type { ChatSession } from "@/lib/chat-types";
import { LIVE_QUERY_OPTIONS, patchQueries } from "@/lib/query-client";
import { CHAT_SESSIONS_CHANGED_EVENT } from "@/lib/session-events";

/** Prefix shared by every filter's list, so one invalidation reaches them all. */
const CHAT_SESSIONS_QUERY_KEY = ["chat-sessions"] as const;

/**
 * The chat with this id from any chat list this tab has loaded, whatever its
 * filter, or undefined when none holds it. Never fetches.
 */
export function findCachedChatSession(
  queryClient: QueryClient,
  id: string,
): ChatSession | undefined {
  for (const [, list] of queryClient.getQueriesData<ChatSession[]>({
    queryKey: CHAT_SESSIONS_QUERY_KEY,
  })) {
    const found = list?.find((session) => session.id === id);
    if (found) return found;
  }
  return undefined;
}

/**
 * False when the lists this tab has loaded show the chat is gone: it is in none
 * of them, and one of them is not the archived list, which does not hold a
 * chat that is not archived. True when a list holds it, and when no list can
 * say. Never fetches.
 */
function chatSessionMayExist(queryClient: QueryClient, id: string): boolean {
  let proves = false;
  for (const [key, list] of queryClient.getQueriesData<ChatSession[]>({
    queryKey: CHAT_SESSIONS_QUERY_KEY,
  })) {
    if (!list) continue;
    if (list.some((session) => session.id === id)) return true;
    if (key[1] !== "archived") proves = true;
  }
  return !proves;
}

/** {@link chatSessionMayExist}, kept current as this tab's chat lists change. True for no id. */
export function useChatSessionMayExist(id: string | null): boolean {
  const queryClient = useQueryClient();
  // Holds the deletion listener, so a delete reaches every cached list while the
  // rail shows even when no list is on screen.
  useEffect(() => retainSessionsChangedInvalidation(queryClient), [queryClient]);
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient],
  );
  return useSyncExternalStore(
    subscribe,
    () => id === null || chatSessionMayExist(queryClient, id),
    () => true,
  );
}

/**
 * Marks chat `id` read in every cached chat list, the only field a read mark
 * changes, so no list is fetched again for it.
 */
export function markChatSessionReadInCache(queryClient: QueryClient, id: string): Promise<void> {
  ledgerOf(queryClient).edits.set(id, { state: { unread: false }, at: tick() });
  return patchQueries<ChatSession[]>(queryClient, CHAT_SESSIONS_QUERY_KEY, (list) =>
    list?.some((session) => session.id === id && session.unread)
      ? list.map((session) => (session.id === id ? { ...session, unread: false } : session))
      : list,
  );
}

const pendingInvalidations = new WeakMap<QueryClient, Promise<void>>();

/**
 * Refetches the active chat lists. Calls made in the same tick share one
 * invalidation: a stop event reaches the sidebar and a task card together, and
 * a read mark can emit several events in a row, and none of them needs its own
 * round trip.
 */
export function invalidateChatSessions(queryClient: QueryClient): Promise<void> {
  const pending = pendingInvalidations.get(queryClient);
  if (pending) return pending;
  const run = Promise.resolve().then(() => {
    pendingInvalidations.delete(queryClient);
    return queryClient.invalidateQueries({ queryKey: CHAT_SESSIONS_QUERY_KEY });
  });
  pendingInvalidations.set(queryClient, run);
  return run;
}

/** What a turn can change in a chat's row, read back from the chat's own row. */
const ROW_STATE_FIELDS = [
  "name",
  "pinnedAt",
  "activityAt",
  "lastSeenActivityAt",
  "unread",
  "running",
  "lastTurnFailed",
  "awaitingGuardian",
  "messageCount",
] as const satisfies readonly (keyof ChatSession)[];

/**
 * Chat-list reads land in any order, so every read and every local edit is
 * stamped from one count as it is asked or made, and one rule decides: in
 * each cached list, a chat's row is from the newest read asked for it, the
 * list's own read or that chat's row alike, and a local edit made after that
 * read was asked stays over what it says.
 */
interface RowLedger {
  /** For each list, by its query hash, and each chat in it: the read its row came from. */
  reads: Map<string, Map<string, number>>;
  /** The newest local edit of each chat, such as a read mark. */
  edits: Map<string, { state: Partial<ChatSession>; at: number }>;
}

const ledgers = new WeakMap<QueryClient, RowLedger>();
let clock = 0;

function tick(): number {
  clock += 1;
  return clock;
}

function ledgerOf(queryClient: QueryClient): RowLedger {
  let ledger = ledgers.get(queryClient);
  if (!ledger) {
    ledger = { reads: new Map(), edits: new Map() };
    ledgers.set(queryClient, ledger);
  }
  return ledger;
}

function readsOf(ledger: RowLedger, queryHash: string): Map<string, number> {
  let reads = ledger.reads.get(queryHash);
  if (!reads) {
    reads = new Map();
    ledger.reads.set(queryHash, reads);
  }
  return reads;
}

/** `row` as a read asked at `asked` says it, with a local edit made since. */
function withNewerEdit(ledger: RowLedger, row: ChatSession, asked: number): ChatSession {
  const edit = ledger.edits.get(row.id);
  return edit && edit.at > asked ? { ...row, ...edit.state } : row;
}

/** A list read asked at `asked`, each chat's row kept where a newer read gave it. */
function landListRead(
  queryClient: QueryClient,
  queryHash: string,
  held: readonly ChatSession[] | undefined,
  list: ChatSession[],
  asked: number,
): ChatSession[] {
  const ledger = ledgerOf(queryClient);
  const reads = readsOf(ledger, queryHash);
  return list.map((row) => {
    const kept = (reads.get(row.id) ?? 0) > asked && held?.find((each) => each.id === row.id);
    if (kept) return kept;
    reads.set(row.id, asked);
    return withNewerEdit(ledger, row, asked);
  });
}

const pendingRowReads = new WeakMap<QueryClient, Map<string, Promise<boolean>>>();

/**
 * Reads chat `id` alone (`GET /chat/sessions/:id`) into every cached chat
 * list that holds it, rather than refetching the lists: a turn that ends
 * changes that chat's row only. When no list holds the chat, it is gone, its
 * archive state changed, or the server is older than the row's list state,
 * it refetches the lists instead and answers false. Calls for the same chat
 * in the same tick share one read: a stop reaches the sidebar and a task card
 * together.
 */
export function refreshChatSessionRow(queryClient: QueryClient, id: string): Promise<boolean> {
  let pending = pendingRowReads.get(queryClient);
  if (!pending) {
    pending = new Map();
    pendingRowReads.set(queryClient, pending);
  }
  const shared = pending.get(id);
  if (shared) return shared;
  const reads = pending;
  const run = Promise.resolve().then(() => {
    reads.delete(id);
    return readRowIntoLists(queryClient, id);
  });
  reads.set(id, run);
  return run;
}

async function readRowIntoLists(queryClient: QueryClient, id: string): Promise<boolean> {
  const held = findCachedChatSession(queryClient, id);
  const asked = tick();
  const row = held ? await readSession(id).catch(() => null) : null;
  if (
    !held ||
    !row ||
    row.awaitingGuardian === undefined ||
    (row.archivedAt ?? null) !== (held.archivedAt ?? null)
  ) {
    await invalidateChatSessions(queryClient);
    return false;
  }
  const state: Partial<ChatSession> = {};
  for (const field of ROW_STATE_FIELDS) Object.assign(state, { [field]: row[field] });
  const ledger = ledgerOf(queryClient);
  for (const query of queryClient.getQueryCache().findAll({ queryKey: CHAT_SESSIONS_QUERY_KEY })) {
    const list = query.state.data as ChatSession[] | undefined;
    const current = list?.find((session) => session.id === id);
    const reads = readsOf(ledger, query.queryHash);
    if (!current || (reads.get(id) ?? 0) > asked) continue;
    reads.set(id, asked);
    const next = withNewerEdit(ledger, { ...current, ...state }, asked);
    queryClient.setQueryData<ChatSession[]>(query.queryKey, (data) =>
      data?.map((session) => (session.id === id ? next : session)),
    );
  }
  return true;
}

/**
 * The one pair of window listeners per client, and how many consumers hold
 * them. One turns a sessions-changed event into an invalidation, which reaches
 * every list under the prefix, so a listener per consumer would refetch each
 * list once per mounted consumer. The other drops a deleted chat from every
 * cached list, since a delete edits only the list on screen and an invalidation
 * refetches only the lists in use.
 */
const sessionsChangedSubscriptions = new WeakMap<
  QueryClient,
  { count: number; stop: () => void }
>();

function retainSessionsChangedInvalidation(queryClient: QueryClient): () => void {
  let subscription = sessionsChangedSubscriptions.get(queryClient);
  if (!subscription) {
    const listener = () => {
      void invalidateChatSessions(queryClient);
    };
    const onDeleted = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      queryClient.setQueriesData<ChatSession[]>({ queryKey: CHAT_SESSIONS_QUERY_KEY }, (list) =>
        list?.filter((session) => session.id !== id),
      );
    };
    window.addEventListener(CHAT_SESSIONS_CHANGED_EVENT, listener);
    window.addEventListener(CHAT_SESSION_DELETED_EVENT, onDeleted);
    subscription = {
      count: 0,
      stop: () => {
        window.removeEventListener(CHAT_SESSIONS_CHANGED_EVENT, listener);
        window.removeEventListener(CHAT_SESSION_DELETED_EVENT, onDeleted);
      },
    };
    sessionsChangedSubscriptions.set(queryClient, subscription);
  }
  subscription.count += 1;
  const held = subscription;
  return () => {
    held.count -= 1;
    if (held.count > 0) return;
    held.stop();
    sessionsChangedSubscriptions.delete(queryClient);
  };
}

function chatSessionsQueryKey(status: SessionStatusFilter, scope: SessionScope | undefined) {
  return [...CHAT_SESSIONS_QUERY_KEY, status, scope ?? "default"] as const;
}

/**
 * The sidebar's chat list, cached across mounts. The list unmounts whenever
 * the guardian leaves Chat or collapses it, so a remount shows the cached rows
 * at once, and refetches behind them once they are older than
 * {@link LIVE_QUERY_OPTIONS}' staleTime; a change made here or a live event
 * invalidates them sooner. A filter change keeps
 * the previous rows until the new list lands. Lists stay cached for the tab's
 * lifetime (`gcTime: Infinity`), since there are at most one per filter and
 * scope, so a long time away from Chat still comes back to rows.
 *
 * Without a `scope` the server's default applies. `enabled: false` holds the
 * fetch back, for a consumer that only needs the list while something is open.
 * `refetchOnShow` reads the list again each time it mounts or is enabled,
 * whatever its age, for a view whose live updates stop while it is not shown,
 * such as the sidebar and the search dialog.
 */
export function useChatSessions(
  status: SessionStatusFilter,
  scope: SessionScope | undefined,
  { enabled = true, refetchOnShow = false }: { enabled?: boolean; refetchOnShow?: boolean } = {},
) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: chatSessionsQueryKey(status, scope),
    queryFn: async ({ signal, queryKey }) => {
      const asked = tick();
      const list = await listSessions(status, scope, signal);
      return landListRead(
        queryClient,
        hashKey(queryKey),
        queryClient.getQueryData<ChatSession[]>(queryKey),
        list,
        asked,
      );
    },
    enabled,
    ...LIVE_QUERY_OPTIONS,
    ...(refetchOnShow ? { staleTime: 0 } : {}),
    gcTime: Number.POSITIVE_INFINITY,
    placeholderData: keepPreviousData,
  });

  const invalidate = useCallback(() => invalidateChatSessions(queryClient), [queryClient]);
  useEffect(() => retainSessionsChangedInvalidation(queryClient), [queryClient]);

  // Edits the cached list of the current filter. A placeholder list belongs to
  // another filter, so there is nothing to edit until this one lands.
  const update = useCallback(
    (fn: (prev: ChatSession[]) => ChatSession[]) => {
      queryClient.setQueryData<ChatSession[]>(chatSessionsQueryKey(status, scope), (prev) =>
        prev ? fn(prev) : prev,
      );
    },
    [queryClient, status, scope],
  );

  return {
    sessions: query.data,
    isError: query.isError,
    refetch: query.refetch,
    invalidate,
    update,
  };
}

/** The list `useChatSession` falls back on, which holds every chat. */
const ALL_CHATS_KEY = chatSessionsQueryKey("all", "all");
const isAllChatsKey = (key: readonly unknown[]) =>
  key.length === ALL_CHATS_KEY.length && key.every((part, i) => part === ALL_CHATS_KEY[i]);

/**
 * Chat `id` from a list a view on screen keeps current, other than the list
 * of every chat: the newest such read that holds it. A list no view observes
 * (the sidebar closed, a filter left) is not kept current, so it never
 * counts. "loading" while such a list is on its first read and may hold it.
 */
function chatSessionElsewhere(
  queryClient: QueryClient,
  id: string,
): ChatSession | "loading" | null {
  let loading = false;
  let found: { session: ChatSession; at: number } | null = null;
  for (const query of queryClient.getQueryCache().findAll({ queryKey: CHAT_SESSIONS_QUERY_KEY })) {
    if (isAllChatsKey(query.queryKey) || !query.isActive()) continue;
    const list = query.state.data as ChatSession[] | undefined;
    if (list === undefined) {
      if (query.state.fetchStatus === "fetching") loading = true;
      continue;
    }
    const session = list.find((each) => each.id === id);
    if (session && (!found || query.state.dataUpdatedAt > found.at)) {
      found = { session, at: query.state.dataUpdatedAt };
    }
  }
  return found?.session ?? (loading ? "loading" : null);
}

/**
 * One chat's row, for a view that shows one chat. It reads a list a view on
 * screen keeps current, such as the sidebar's, and keeps the list of every
 * chat (`all`, `all`) only when none of them holds the chat once they have
 * loaded: an archived chat, the sidebar closed, or no list loaded at all.
 */
export function useChatSession(id: string) {
  const queryClient = useQueryClient();
  const subscribe = useCallback(
    (onChange: () => void) => queryClient.getQueryCache().subscribe(onChange),
    [queryClient],
  );
  const elsewhere = useSyncExternalStore(
    subscribe,
    () => chatSessionElsewhere(queryClient, id),
    () => "loading" as const,
  );
  const { sessions, invalidate } = useChatSessions("all", "all", { enabled: elsewhere === null });
  const refreshRow = useCallback(() => refreshChatSessionRow(queryClient, id), [queryClient, id]);
  return {
    session:
      elsewhere && elsewhere !== "loading"
        ? elsewhere
        : sessions?.find((session) => session.id === id),
    invalidate,
    /** Reads this chat's row again, alone: {@link refreshChatSessionRow}. */
    refreshRow,
  };
}
