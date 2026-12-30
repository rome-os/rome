import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { parseTaskStatus } from "@rome/api-types/concierge-task-status";
import { isPlainClick } from "@/lib/plain-click";
import { cn } from "@/lib/utils";
import { TaskGlyph } from "../TaskGlyph";
import { itemKey, rowView, taskState, useChatTaskList } from "../TaskList";
import { QuickListNote, QuickListSkeleton } from "./QuickListParts";
import { quickTasks } from "./quick-tasks";

/**
 * The few rows of a Concierge chat's task list worth a glance (`quickTasks`).
 * A task's row opens its task chat; any other row opens nothing, as in the
 * task list.
 */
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
  const items = quickTasks(data.groups);
  if (items.length === 0) return <QuickListNote>{t("concierge.quickBar.noTasks")}</QuickListNote>;
  return (
    <ul className="min-h-0 overflow-y-auto overscroll-contain p-1">
      {items.map((item) => {
        if (item.kind !== "task") {
          return (
            <li key={itemKey(item)} className={rowClass}>
              <RowContent {...rowView(item, t, now, i18n.language)} />
            </li>
          );
        }
        const { task } = item;
        const status = parseTaskStatus(task.status, task.endReason);
        return (
          <li key={itemKey(item)}>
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
              className={cn(
                rowClass,
                "touch-row outline-none outline-1 -outline-offset-1 outline-transparent transition-colors hover:bg-surface-hover focus-visible:outline-solid focus-visible:outline-ring/50",
              )}
            >
              <RowContent
                glyph={<TaskGlyph status={status} />}
                title={task.title}
                // A task that waits for an event has no time to say.
                state={
                  taskState(item, t, now, i18n.language, undefined) ||
                  t(`concierge.taskList.groups.${status.status}`)
                }
                tone={status.status === "needs_you" ? "warning" : undefined}
              />
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

const rowClass = "flex min-w-0 items-center gap-3 rounded-8 px-2 py-2";

function RowContent({
  glyph,
  title,
  state,
  tone,
  dimmed,
}: {
  glyph: ReactNode;
  title: string;
  state: string;
  tone?: "warning" | "destructive";
  dimmed?: boolean;
}) {
  return (
    <>
      <span className={cn("flex shrink-0", dimmed && "opacity-60")}>{glyph}</span>
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            "block truncate text-ui",
            dimmed ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {title}
        </span>
        {state ? (
          <span
            className={cn(
              "block truncate text-aux",
              tone === "warning"
                ? "text-warning"
                : tone === "destructive"
                  ? "text-destructive"
                  : "text-muted-foreground",
            )}
          >
            {state}
          </span>
        ) : null}
      </span>
    </>
  );
}
