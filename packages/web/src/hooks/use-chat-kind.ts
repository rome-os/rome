import type { ChatKind } from "@rome/api-types/chat";
import type {
  ConciergeChatConnection,
  ConciergeChatDto,
  ConciergeChatsResponse,
} from "@rome/api-types/concierge";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { findCachedChatSession } from "@/hooks/use-chat-sessions";
import {
  CONCIERGE_CHAT_ID,
  CONCIERGE_CHATS_QUERY_KEY,
  useConciergeChat,
  useConciergeChatsQuery,
} from "@/hooks/use-concierge";
import { getSession } from "@/lib/chat-api";
import type { ChatSession } from "@/lib/chat-types";

/** What kind a chat is, and what it is with, as core says (docs/domains/chats.md#chat-kind). */
export interface KnownChatKind {
  kind: ChatKind;
  /** The app an app chat is with. */
  appId?: string;
  appMain?: true;
  /** Where a chat on a connection is (docs/domains/chats.md#chat-on-a-connection). */
  connection?: ConciergeChatConnection;
}

// A Concierge chats list holds only Concierge chats, each marked when it is
// its owner's main chat, so its row says the kind core gave the chat.
function ofConciergeRow(row: ConciergeChatDto): KnownChatKind {
  return {
    kind: row.main ? "main" : "topic",
    ...(row.appId ? { appId: row.appId } : {}),
    ...(row.appMain ? { appMain: true as const } : {}),
    ...(row.connection ? { connection: row.connection } : {}),
  };
}

function ofSession(session: ChatSession): KnownChatKind {
  return {
    kind: session.kind,
    ...(session.appId ? { appId: session.appId } : {}),
    ...(session.appMain ? { appMain: true as const } : {}),
    ...(session.connection ? { connection: session.connection } : {}),
  };
}

/** The kind any list this tab has loaded says chat `id` is, or null when none holds it. */
function cachedKind(queryClient: QueryClient, id: string): KnownChatKind | null {
  for (const [, data] of queryClient.getQueriesData<ConciergeChatsResponse>({
    queryKey: CONCIERGE_CHATS_QUERY_KEY,
  })) {
    const row = data?.chats?.find((chat) => chat.id === id);
    if (row) return ofConciergeRow(row);
  }
  const session = findCachedChatSession(queryClient, id);
  return session ? ofSession(session) : null;
}

/**
 * What kind chat `id` is: from the lists this tab has loaded, else from the
 * chat's own read. Every chat surface asks here, so the dashboard never works
 * a chat's kind out for itself. It reads the lists without asking for them,
 * so its only request is that one read. `undefined` while it is not known
 * yet, null for no chat and for one that is gone.
 */
export function useChatKind(id: string | null | undefined): KnownChatKind | null | undefined {
  const queryClient = useQueryClient();
  const { chatId: mainChatId } = useConciergeChat(false);
  const listed = useConciergeChatsQuery("mine", false).data?.chats?.find((chat) => chat.id === id);
  const known = !id
    ? null
    : id === mainChatId || (mainChatId === null && id === CONCIERGE_CHAT_ID)
      ? ({ kind: "main" } as const)
      : listed
        ? ofConciergeRow(listed)
        : cachedKind(queryClient, id);
  const read = useQuery({
    queryKey: ["chat-kind", id],
    queryFn: async () => {
      const session = await getSession(id as string);
      return session ? ofSession(session) : null;
    },
    enabled: !!id && known === null,
    // A chat keeps its kind, and its app and its connection, for good.
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  if (!id) return null;
  if (known) return known;
  if (read.isError) return null;
  return read.data;
}
