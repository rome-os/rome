import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { parseTaskStatus } from "@rome/api-types/concierge-task-status";
import { isPlainClick } from "@/lib/plain-click";
import { cn } from "@/lib/utils";
import { TaskGlyph } from "../TaskGlyph";
import { taskState, useChatTaskList } from "../TaskList";
import { QuickListNote, QuickListSkeleton } from "./QuickListParts";
import { quickTasks } from "./quick-tasks";

/** A Concierge chat's few tasks worth a glance (`quickTasks`), each opening its task chat. */
export function QuickTaskList({
  chatId,
  onOpenTask,
  onNavigate,
}: {
  chatId: string;
  /** Opens a task chat beside the chat. Absent where a row goes to its page. */
  onOpenTask?: (taskChatId: string, name: string) => void;
  /** A row's link was followed to the task chat's page. */
  onNavigate: () => void;
}) {
  const { t, i18n } = useTranslation("chat");
  const { data, isError } = useChatTaskList(chatId);
  // The layer is open for moments, so its times stand as they were on opening.
  const [now] = useState(() => Date.now());
  if (!data) {
    return isError ? (
      <QuickListNote>{t("concierge.taskList.loadFailed")}</QuickListNote>
    ) : (
      <QuickListSkeleton label={t("concierge.taskList.loading")} />
    );
  }
  const tasks = quickTasks(data.groups);
  if (tasks.length === 0) return <QuickListNote>{t("concierge.quickBar.noTasks")}</QuickListNote>;
  return (
    <ul className="min-h-0 overflow-y-auto overscroll-contain p-1">
      {tasks.map((item) => {
        const { task } = item;
        const status = parseTaskStatus(task.status, task.endReason);
        return (
          <li key={task.id} data-quick-task={status.status}>
            <Link
              to={`/chat/${encodeURIComponent(task.chat.id)}`}
              onClick={(event) => {
                if (onOpenTask && isPlainClick(event)) {
                  event.preventDefault();
                  onOpenTask(task.chat.id, task.title);
                  return;
                }
                onNavigate();
              }}
              className="touch-row flex min-w-0 items-center gap-3 rounded-8 px-2 py-1.5 outline-none outline-1 -outline-offset-1 outline-transparent transition-colors hover:bg-surface-hover focus-visible:outline-solid focus-visible:outline-ring/50"
            >
              <span className="flex shrink-0">
                <TaskGlyph status={status} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-ui text-foreground">{task.title}</span>
                <span
                  className={cn(
                    "block truncate text-aux",
                    status.status === "needs_you" ? "text-warning" : "text-muted-foreground",
                  )}
                >
                  {/* A task that waits for an event has no time to say. */}
                  {taskState(item, t, now, i18n.language, undefined) ||
                    t(`concierge.taskList.groups.${status.status}`)}
                </span>
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
