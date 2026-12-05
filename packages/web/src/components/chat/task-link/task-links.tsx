// What a Concierge chat's task links show: each task chat's live name and
// status (docs/domains/chats.md#task-link). The links in a transcript watch
// the task chats they name while they are drawn, and a read answers for many
// of them. A task may come from any of the owner's Concierge chats. The
// chat's `tasks_changed` events, which fire on any of its owner's tasks, read
// again the watched task chats they name, so a chip moves as its task chat
// runs. `TaskLinkReader` decides what is read when.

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
 * Reads the status of the task links under it. Only a Concierge chat's
 * transcript sets it up: a task link anywhere else reads as its text.
 */
export function TaskLinksProvider({ chatId, children }: { chatId: string; children: ReactNode }) {
  // One reader per chat: what one chat's links read is not another's.
  const value = useMemo(
    () => ({
      chatId,
      reader: new TaskLinkReader(
        async (ids) =>
          (
            await fetchJson<TaskLinksResponse>(
              `/api/chats/${encodeURIComponent(chatId)}/task-links?ids=${encodeURIComponent(ids.join(","))}`,
              { fallback: "Failed to read the task links" },
            )
          ).tasks,
      ),
    }),
    [chatId],
  );
  const reader = value.reader;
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
