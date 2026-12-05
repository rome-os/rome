// What a Concierge chat's task links show: each task chat's live name and
// status (docs/domains/chats.md#task-link). The links in a transcript watch
// the task chats they name while they are drawn, and a read answers for many
// of them. A task may come from any of the owner's Concierge chats. The
// chat's `tasks_changed` events, which fire on any of its owner's tasks, read
// again the watched task chats they name, so a chip moves as its task chat
// runs. `TaskLinkReader` decides what is read when.

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import { z } from "zod";
import { chatTasksTopicName } from "@rome/api-types/live-events";
import { TASK_LIST_CHANGED_EVENT, type TaskLinksResponse } from "@rome/api-types/task-list";
import { useLiveEvents } from "@/hooks/use-live-events";
import { fetchJson } from "@/lib/fetch-json";
import { TaskLinkReader, type TaskLinkState } from "./task-link-reader";

export type { TaskLinkState } from "./task-link-reader";

const changedSchema = z.object({
  chatId: z.string(),
  follows: z.literal(true).optional(),
  taskIds: z.array(z.string()).optional(),
});

interface TaskLinksValue {
  /** The Concierge chat the links are drawn in. */
  chatId: string;
  reader: TaskLinkReader;
}

const TaskLinksContext = createContext<TaskLinksValue | null>(null);

/**
 * Each chat's reader, kept for the dashboard's life beside its query cache,
 * so a chat shown again draws its chips at once. One chat's links are not
 * another's.
 */
const readers = new WeakMap<QueryClient, Map<string, TaskLinkReader>>();

function readerOf(queryClient: QueryClient, chatId: string): TaskLinkReader {
  let byChat = readers.get(queryClient);
  if (!byChat) {
    byChat = new Map();
    readers.set(queryClient, byChat);
  }
  let reader = byChat.get(chatId);
  if (!reader) {
    reader = new TaskLinkReader(
      async (ids) =>
        (
          await fetchJson<TaskLinksResponse>(
            `/api/chats/${encodeURIComponent(chatId)}/task-links?ids=${encodeURIComponent(ids.join(","))}`,
            { fallback: "Failed to read the task links" },
          )
        ).tasks,
    );
    byChat.set(chatId, reader);
  }
  return reader;
}

/**
 * Reads the status of the task links under it. Only a Concierge chat's
 * transcript sets it up: a task link anywhere else reads as its text.
 */
export function TaskLinksProvider({ chatId, children }: { chatId: string; children: ReactNode }) {
  const queryClient = useQueryClient();
  const reader = readerOf(queryClient, chatId);
  const value = useMemo(() => ({ chatId, reader }), [chatId, reader]);
  // Shown again, the chips draw what was read before at once, and read it
  // again, since changes went unheard while the chat was away.
  useEffect(() => reader.reconnected(), [reader]);
  useLiveEvents(
    {
      topic: chatTasksTopicName(chatId),
      sseUrl: `/api/chats/${encodeURIComponent(chatId)}/tasks/events`,
    },
    {
      [TASK_LIST_CHANGED_EVENT]: {
        schema: changedSchema,
        fn: ({ taskIds }) => reader.changed(taskIds),
      },
    },
    { onReconnect: () => reader.reconnected() },
  );
  return <TaskLinksContext.Provider value={value}>{children}</TaskLinksContext.Provider>;
}

/**
 * Task chat `id`'s name and status as this chat's links show them. Outside a
 * Concierge chat, and for a task chat that is not this chat's owner's, or does
 * not exist, there is none: the link reads as its text.
 */
export function useTaskLink(id: string): TaskLinkState {
  const links = useContext(TaskLinksContext);
  const reader = links?.reader;
  useEffect(() => reader?.watch(id), [reader, id]);
  useSyncExternalStore(reader?.subscribe ?? noSubscribe, () => reader?.version ?? 0);
  return reader ? reader.state(id) : { state: "none" };
}

const noSubscribe = () => () => {};

/** The Concierge chat a task link is drawn in, or null outside one. */
export function useTaskLinksChat(): string | null {
  return useContext(TaskLinksContext)?.chatId ?? null;
}

/** {@link TaskLinksProvider} for a Concierge chat, and nothing around any other chat. */
export function TaskLinksScope({
  chatId,
  children,
}: {
  chatId: string | null;
  children: ReactNode;
}) {
  return chatId ? (
    <TaskLinksProvider chatId={chatId}>{children}</TaskLinksProvider>
  ) : (
    <>{children}</>
  );
}
