import { useQuery, useQueryClient } from "@tanstack/react-query";
import { chatTasksTopicName } from "@rome/api-types/live-events";
import { TASK_LIST_CHANGED_EVENT } from "@rome/api-types/task-list";
import { z } from "zod";
import { chatSessionTopic, useLiveEvents } from "@/hooks/use-live-events";
import { createContext, useContext } from "react";
import {
  CHAT_OUTPUTS_CHANGED_EVENT,
  type ChatOutputDto,
  type ChatOutputsResponse,
} from "@rome/api-types/chat-outputs";
import { fetchJson } from "@/lib/fetch-json";

export const chatOutputsKey = (chatId: string) => ["chat-outputs", chatId] as const;

const listUrl = (chatId: string) => `/api/chat/sessions/${encodeURIComponent(chatId)}/outputs`;

/**
 * How often the tab reads again while earlier outputs are still being read
 * back, on a server that does not say when they change (`pushesChanges`).
 */
const INDEXING_REFETCH_MS = 3000;

const outputsChangedSchema = z.object({ chatId: z.string() });

/** The query for chat `chatId`'s outputs, newest first. */
export function chatOutputsQuery(chatId: string) {
  return {
    queryKey: chatOutputsKey(chatId),
    queryFn: () =>
      fetchJson<ChatOutputsResponse>(listUrl(chatId), { fallback: "Failed to load outputs" }),
  };
}

/**
 * Chat `chatId`'s outputs while something shows them; nothing while there is
 * no chat. Reads again whenever the server says they changed, once the topic
 * is first subscribed (a change before then was never sent here), and once
 * the live connection comes back. A server that does not say so is read
 * again every few seconds while earlier outputs are still being read back.
 */
export function useChatOutputs(chatId: string | null) {
  const queryClient = useQueryClient();
  // A read already under way may have started before the change: it is
  // dropped for a fresh one, which a first read would otherwise be reused for.
  const refetch = () => {
    if (!chatId) return;
    const queryKey = chatOutputsKey(chatId);
    void queryClient
      .cancelQueries({ queryKey })
      .then(() => queryClient.invalidateQueries({ queryKey }));
  };
  useLiveEvents(
    chatSessionTopic(chatId ?? ""),
    { [CHAT_OUTPUTS_CHANGED_EVENT]: { schema: outputsChangedSchema, fn: refetch } },
    { enabled: Boolean(chatId), onReconnect: refetch, onSubscribed: refetch },
  );
  return useQuery({
    ...chatOutputsQuery(chatId ?? ""),
    enabled: Boolean(chatId),
    // A list kept from an earlier look may have missed a change no one was
    // listening for, even when the chat's topic was held all along.
    refetchOnMount: "always",
    refetchInterval: (query) => indexingRefetchOf(query.state.data),
  });
}

/** How often a list is read again on a timer: only while indexing, on a server that does not push. */
export function indexingRefetchOf(list: ChatOutputsResponse | undefined): number | false {
  return list?.indexing && !list.pushesChanges ? INDEXING_REFETCH_MS : false;
}

/**
 * A thumbnail URL asked at `width`: `w` added to whatever query it carries,
 * since the server may put one in it.
 */
export function thumbnailAt(url: string, width: number): string {
  return `${url}${url.includes("?") ? "&" : "?"}w=${width}`;
}

/**
 * The output a chat message's link points at: a link to a file in the
 * projects folder (its decoded `/projects/…` path), to a shown copy
 * (`/api/assets/…`), or the file's absolute path, as any time it was written
 * or shown named it. A path that names an output as it is, `#` or `?` in its
 * name, is that output; otherwise a query or fragment is left off. Undefined
 * for any other link, a folder's included.
 */
export function outputOfLink(
  outputs: readonly ChatOutputDto[] | undefined,
  path: string,
): ChatOutputDto | undefined {
  if (!outputs) return undefined;
  const named = (link: string) =>
    outputs.find(
      (output) => (output.link !== null && output.link === link) || output.links?.includes(link),
    );
  return named(path) ?? named(path.split(/[?#]/)[0] ?? path);
}

const taskListChangedSchema = z.object({ chatId: z.string(), list: z.literal(false).optional() });

/**
 * Reads Concierge chat `chatId`'s outputs again whenever its task list
 * changes, as when a task chat's turn ends, so a file a task chat made shows
 * up without the Concierge chat's own turn, and a task chat renamed or
 * deleted shows so.
 */
export function useTaskChatOutputs(chatId: string, enabled: boolean) {
  const queryClient = useQueryClient();
  useLiveEvents(
    {
      topic: chatTasksTopicName(chatId),
      sseUrl: `/api/chats/${encodeURIComponent(chatId)}/tasks/events`,
    },
    {
      [TASK_LIST_CHANGED_EVENT]: {
        schema: taskListChangedSchema,
        // Only another chat's task changed: none of this chat's task chats made anything.
        fn: ({ list }) => {
          if (list !== false)
            void queryClient.invalidateQueries({ queryKey: chatOutputsKey(chatId) });
        },
      },
    },
    { enabled },
  );
}

/** What a message link in a chat asks of the chat's outputs. */
export interface OutputLinks {
  /**
   * Opens the Outputs tab on the output `path` links to and answers true, or
   * answers false when `path` is none of the chat's outputs. Reads the list
   * only now, when a link asks.
   */
  open: (path: string) => Promise<boolean>;
}

export const OutputLinksContext = createContext<OutputLinks | null>(null);

/** The chat's outputs as message links see them, or null outside a chat. */
export function useOutputLinks(): OutputLinks | null {
  return useContext(OutputLinksContext);
}

export type ChatOutput = ChatOutputDto;
