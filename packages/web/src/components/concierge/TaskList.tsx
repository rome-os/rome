import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  CircleCheck,
  Clock,
  Ellipsis,
  Newspaper,
  Pause,
  Play,
  Radio,
  Square,
  Trash2,
  Workflow,
  X,
} from "lucide-react";
import {
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { z } from "zod";
import {
  TASK_LIST_CHANGED_EVENT,
  TASK_LIST_ENDED_PAGE,
  type TaskListBriefItem,
  type TaskListCheckItem,
  type TaskListFollowItem,
  type TaskListGroupKey,
  type TaskListItem,
  type TaskListResponse,
  type TaskListRoutineItem,
  type TaskListTaskItem,
} from "@rome/api-types/task-list";
import { parseTaskStatus } from "@rome/api-types/concierge-task-status";
import { chatTasksTopicName } from "@rome/api-types/live-events";
import { RomeConfirmDialog } from "@/components/rome-confirm-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useLiveEvents } from "@/hooks/use-live-events";
import { useMediaQuery } from "@/hooks/use-media-query";
import { fetchJson } from "@/lib/fetch-json";
import { isPlainClick } from "@/lib/plain-click";
import { formatMessageTimestamp } from "@/lib/message-timestamp";
import { cn } from "@/lib/utils";
import { TaskGlyph } from "./TaskGlyph";
import { formatTaskTime } from "./tasks";
import { describeRoutineTrigger, describeTaskSchedule, formatClock } from "./task-list-words";

export const chatTaskListKey = (chatId: string) => ["chat-tasks", chatId] as const;
const listUrl = (chatId: string) => `/api/chats/${encodeURIComponent(chatId)}/tasks`;
/** The list, from `cursor` on for the ended group alone. */
const readUrl = (chatId: string, cursor?: string) =>
  cursor ? `${listUrl(chatId)}?endedBefore=${encodeURIComponent(cursor)}` : listUrl(chatId);
const changedSchema = z.object({
  chatId: z.string(),
  follows: z.literal(true).optional(),
  list: z.literal(false).optional(),
});

/** How many ended rows show at first, and how many more each "Show more" adds. */
export const ENDED_PAGE = TASK_LIST_ENDED_PAGE;

type Translate = ReturnType<typeof useTranslation<"chat">>["t"];

/** One quiet line under a row's title: its state, then the time that goes with it. */
const stateLine = (...parts: Array<string | null | undefined | false>) =>
  parts.filter(Boolean).join(" · ");

/**
 * A Concierge chat's task list, read now and whenever the server says
 * something in it changed. The header reads it too, for the dot on its Tasks
 * button.
 */
export function useChatTaskList(chatId: string | null) {
  const { t } = useTranslation("chat");
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: chatTaskListKey(chatId ?? ""),
    enabled: chatId !== null,
    queryFn: () =>
      fetchJson<TaskListResponse>(readUrl(chatId ?? ""), {
        fallback: t("concierge.taskList.loadFailed"),
      }),
  });
  const reread = async () => {
    const queryKey = chatTaskListKey(chatId ?? "");
    // With nothing shown yet, a read on its way would answer for this change
    // with what it read before it, so it is dropped and read again.
    if (queryClient.getQueryData(queryKey) === undefined) {
      await queryClient.cancelQueries({ queryKey });
    }
    return queryClient.invalidateQueries({ queryKey });
  };
  useLiveEvents(
    {
      topic: chatTasksTopicName(chatId ?? ""),
      sseUrl: `${listUrl(chatId ?? "")}/events`,
    },
    {
      [TASK_LIST_CHANGED_EVENT]: {
        schema: changedSchema,
        fn: ({ list }) => {
          if (!chatId) return;
          // Only another chat's task changed, which this list does not show.
          if (list !== false) void reread();
        },
      },
    },
    {
      enabled: chatId !== null,
      onReconnect: () => {
        void reread();
      },
    },
  );
  return {
    ...query,
    reread,
    /** Whether a task chat of the chat needs its owner. */
    needsYou: query.data?.groups.some((group) => group.key === "needs_you") ?? false,
  };
}

/** A row title's tooltip: when it ended, for a task chat that did. */
function timesOf(t: Translate, endedAt?: number | null): string[] {
  const at = (value: number) => formatMessageTimestamp(new Date(value).toISOString());
  return endedAt != null ? [t("concierge.taskList.endedAt", { when: at(endedAt) })] : [];
}

/** One action of a row's ⋯ menu. */
interface RowAction {
  text: string;
  icon: ReactNode;
  destructive?: boolean;
  /** Shown only on a screen without hover, where the row offers it no other way. */
  touchOnly?: boolean;
  onSelect: () => void;
}

/**
 * A row of the task list, the same for every kind: a mark, the title, and one
 * line of state and time under it. A task chat's row opens its chat when
 * pressed, `to` being the chat. The right side holds only the ⋯ button of the
 * row's actions, shown on hover and focus and always on a touch screen; a
 * pending row keeps it shown and disabled.
 */
function Row({
  glyph,
  title,
  times = [],
  to,
  state,
  tone,
  dimmed,
  actions = [],
  pending = false,
  onNavigate,
}: {
  glyph: ReactNode;
  title: string;
  /** The title's tooltip lines, such as when the row ended. */
  times?: string[];
  /** Where pressing the row goes: its task chat. */
  to?: string;
  state: string;
  tone?: "warning" | "destructive";
  dimmed?: boolean;
  actions?: RowAction[];
  /** An action is under way: the menu stays shown and takes no other. */
  pending?: boolean;
  onNavigate?: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const { t } = useTranslation("chat");
  const titleClass = cn(
    "min-w-0 truncate text-ui",
    dimmed ? "text-muted-foreground" : "text-foreground",
  );
  const titleEl = <span className={titleClass}>{title}</span>;
  return (
    <li
      data-task-list-row
      className={cn(
        "group/row relative flex min-h-12 items-center gap-3 px-3 py-2 transition-colors hover:bg-surface-hover",
      )}
    >
      <span className={cn("flex shrink-0", dimmed && "opacity-60")}>{glyph}</span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1">
          {to ? (
            // The whole row is the link: its box covers the row, and the
            // menu sits above it.
            <Link
              to={to}
              onClick={onNavigate}
              className={cn(
                titleClass,
                "outline-none outline-1 -outline-offset-1 outline-transparent after:absolute after:inset-0 focus-visible:after:outline-solid focus-visible:after:outline-1 focus-visible:after:-outline-offset-1 focus-visible:after:outline-ring/50",
              )}
            >
              {title}
            </Link>
          ) : times.length > 0 ? (
            <Tooltip>
              <TooltipTrigger asChild>{titleEl}</TooltipTrigger>
              <TooltipContent side="top" align="start">
                {times.map((line) => (
                  <div key={line}>{line}</div>
                ))}
              </TooltipContent>
            </Tooltip>
          ) : (
            titleEl
          )}
        </div>
        {state ? (
          <div
            className={cn(
              "truncate text-aux",
              tone === "warning"
                ? "text-warning"
                : tone === "destructive"
                  ? "text-destructive"
                  : "text-muted-foreground",
            )}
          >
            {state}
          </div>
        ) : null}
      </div>
      {actions.length > 0 ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t("concierge.taskList.actions.more", { title })}
              disabled={pending}
              className={cn(
                "relative z-10 flex size-7 shrink-0 items-center justify-center rounded-6 text-muted-foreground outline-none transition-[opacity,color,background-color] hover:bg-surface-active hover:text-foreground focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-ring/50 disabled:pointer-events-none data-[state=open]:bg-surface-active data-[state=open]:text-foreground data-[state=open]:opacity-100",
                !pending &&
                  "touch-show opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100",
              )}
            >
              <Ellipsis className="size-4" aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="end" className="min-w-[160px]">
            {actions.map((action) => (
              <DropdownMenuItem
                key={action.text}
                variant={action.destructive ? "destructive" : undefined}
                className={cn(action.touchOnly && "hidden [@media(hover:none)]:flex")}
                onPointerDown={pressedOnItem}
                onPointerUp={releasedOnItem}
                onSelect={action.onSelect}
              >
                {action.icon}
                {action.text}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </li>
  );
}

/**
 * A row's menu item acts only on a press that started on it. Radix also
 * selects an item on a release with no press on it, so a press elsewhere
 * that ends over a menu just opened would act with no click on the item.
 */
const PRESSED_ON_ITEM = "taskListPressed";
function pressedOnItem(event: PointerEvent<HTMLDivElement>) {
  event.currentTarget.dataset[PRESSED_ON_ITEM] = "true";
}
function releasedOnItem(event: PointerEvent<HTMLDivElement>) {
  const pressed = event.currentTarget.dataset[PRESSED_ON_ITEM] === "true";
  delete event.currentTarget.dataset[PRESSED_ON_ITEM];
  // A prevented release stops Radix selecting the item on it.
  if (!pressed) event.preventDefault();
}

/** What a row is doing while its action is under way, as its line says it. */
type Pending =
  | "stopping"
  | "finishing"
  | "cancelling"
  | "pausing"
  | "resuming"
  | "deleting"
  | "unfollowing";

/** The pending actions that last until the task reads as ended, not just the next read. */
const UNTIL_ENDED: ReadonlySet<Pending> = new Set(["stopping", "finishing"]);

/** What a task chat's line says: its status word, then the time that goes with it. */
export function taskState(
  item: TaskListTaskItem,
  t: Translate,
  now: number,
  locale: string,
  pending: Pending | undefined,
): string {
  if (pending) return t(`concierge.taskList.pending.${pending}`);
  const { task, schedule, check } = item;
  const status = parseTaskStatus(task.status, task.endReason);
  const repeats = schedule ? describeTaskSchedule(schedule, t, locale) : null;
  const when = (at: number) => formatTaskTime(at, now, locale);
  switch (status.status) {
    case "needs_you":
      return stateLine(
        task.openWait?.kind === "approval"
          ? t("concierge.taskList.task.waitingApproval")
          : t("concierge.taskList.task.waitingAnswer"),
        task.waitingSince != null && when(task.waitingSince),
      );
    case "active":
      return stateLine(repeats, t("concierge.taskList.task.active"), when(task.updatedAt));
    case "later":
      if (check?.at != null) {
        return check.recurring
          ? stateLine(repeats, when(check.at))
          : t("concierge.taskList.task.checksIn", { when: when(check.at) });
      }
      // A check the task chat scheduled for itself is in that chat, not this one.
      if (task.laterAt != null) {
        return stateLine(
          repeats,
          t("concierge.taskList.task.checksIn", { when: when(task.laterAt) }),
        );
      }
      return repeats ?? "";
    case "ended":
      return stateLine(
        t(`concierge.taskList.task.ended.${status.endReason ?? "done"}`),
        when(task.completedAt ?? task.updatedAt),
      );
  }
}

/** How a row reads, whichever list shows it. */
interface RowView {
  glyph: ReactNode;
  title: string;
  state: string;
  tone?: "destructive";
  dimmed?: boolean;
}

const rowGlyph = "size-4 shrink-0 text-subtle-foreground";

/** How a reminder, a follow, a routine and the daily briefs read. */
export function rowView(
  item: Exclude<TaskListItem, TaskListTaskItem>,
  t: Translate,
  now: number,
  locale: string,
): RowView {
  const at = (value: number | null) => (value === null ? null : formatTaskTime(value, now, locale));
  switch (item.kind) {
    case "check": {
      const { check } = item;
      const when = at(check.at);
      return {
        glyph: <Clock className={rowGlyph} aria-hidden />,
        title: check.name,
        state: check.waitingFor
          ? stateLine(t("concierge.taskList.check.waiting", { what: check.waitingFor }), when)
          : when
            ? t("concierge.taskList.task.checksIn", { when })
            : "",
      };
    }
    case "follow":
      return {
        glyph: <Radio className={rowGlyph} aria-hidden />,
        title: followTitle(item),
        // Core says whether the follow's service delivers it now.
        state: stateLine(
          item.target && item.label,
          item.state === "unavailable"
            ? t("concierge.taskList.follow.unavailable")
            : item.state === "off" && t("concierge.taskList.follow.off"),
        ),
        dimmed: item.state !== "active",
      };
    case "routine": {
      const failed = item.lastRun?.status === "error";
      return {
        glyph: <Workflow className={rowGlyph} aria-hidden />,
        title: item.name,
        state: stateLine(
          describeRoutineTrigger(item.trigger, t, locale),
          !item.enabled && t("concierge.taskList.routine.paused"),
          at(item.nextRunAt),
          failed && t("concierge.taskList.routine.lastFailed"),
          item.fromTask && t("concierge.taskList.routine.fromTask", { title: item.fromTask.title }),
        ),
        tone: failed ? "destructive" : undefined,
        dimmed: !item.enabled,
      };
    }
    case "brief": {
      const times = new Intl.ListFormat(locale, { style: "short", type: "unit" }).format(
        item.times.map((time) => formatClock(time, locale)),
      );
      return {
        glyph: <Newspaper className={rowGlyph} aria-hidden />,
        title: t("concierge.taskList.brief.title"),
        state: stateLine(
          t("concierge.taskList.schedule.daily", { time: times }),
          !item.enabled && t("concierge.taskList.routine.paused"),
          at(item.nextAt),
        ),
        dimmed: !item.enabled,
      };
    }
  }
}

/** `view` while the row's action is under way: its line says that instead. */
const withPending = (view: RowView, t: Translate, pending: Pending | undefined): RowView =>
  pending ? { ...view, state: t(`concierge.taskList.pending.${pending}`), tone: undefined } : view;

const actionIcon = "size-3.5 shrink-0";

/**
 * A one-off task's status mark, which hover turns into its Mark as done
 * check: pressing it ends the task done. On a screen without hover it is
 * only the mark.
 */
function DoneMark({
  title,
  glyph,
  pending,
  onDone,
}: {
  title: string;
  glyph: ReactNode;
  pending: boolean;
  onDone: () => void;
}) {
  const { t } = useTranslation("chat");
  // Without hover the check never shows, so a tap would end the task with
  // nothing to say it will: the mark stays a mark, and the row's ⋯ menu
  // holds Mark as done.
  const noHover = useMediaQuery("(hover: none)");
  if (noHover) return <>{glyph}</>;
  const swap = !pending && "group-hover/row:hidden group-focus-visible/done:hidden";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={t("concierge.taskList.actions.markDoneTask", { title })}
          disabled={pending}
          onClick={onDone}
          className="group/done relative z-10 -m-1 flex rounded-full p-1 outline-none focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-ring/50 disabled:pointer-events-none"
        >
          <span className={cn("flex", swap)}>{glyph}</span>
          <CircleCheck
            aria-hidden
            className={cn(
              "hidden size-4 shrink-0 text-subtle-foreground transition-colors group-hover/done:text-success/80",
              !pending && "group-hover/row:flex group-focus-visible/done:flex",
            )}
          />
        </button>
      </TooltipTrigger>
      <TooltipContent>{t("concierge.taskList.actions.markDone")}</TooltipContent>
    </Tooltip>
  );
}

function TaskRow({
  item,
  now,
  pending,
  onStop,
  onDone,
  onNavigate,
  onOpenTask,
}: {
  item: TaskListTaskItem;
  now: number;
  pending: Pending | undefined;
  onStop: () => void;
  onDone: () => void;
  onNavigate?: () => void;
  onOpenTask?: (taskChatId: string, name: string) => void;
}) {
  const { t, i18n } = useTranslation("chat");
  const { task } = item;
  const status = parseTaskStatus(task.status, task.endReason);
  // A one-off task that has not ended can be marked done; a scheduled one only stopped.
  const markable = status.status !== "ended" && item.schedule === null;
  // Stop, on every task chat that has not ended: the row itself opens it.
  // A scheduled task's Stop ends its schedule too. Mark as done is on the
  // status mark, and in the menu only where there is no hover to show it.
  const actions: RowAction[] =
    status.status === "ended"
      ? []
      : [
          ...(markable
            ? [
                {
                  text: t("concierge.taskList.actions.markDone"),
                  icon: <CircleCheck className={actionIcon} aria-hidden />,
                  touchOnly: true,
                  onSelect: onDone,
                },
              ]
            : []),
          {
            text: t("concierge.taskList.actions.stop"),
            icon: <Square className={actionIcon} aria-hidden />,
            onSelect: onStop,
          },
        ];
  const glyph = <TaskGlyph status={status} />;
  return (
    <Row
      glyph={
        markable ? (
          <DoneMark
            title={task.title}
            glyph={glyph}
            pending={pending !== undefined}
            onDone={onDone}
          />
        ) : (
          glyph
        )
      }
      title={task.title}
      times={timesOf(t, status.status === "ended" ? (task.completedAt ?? task.updatedAt) : null)}
      to={`/chat/${encodeURIComponent(task.chat.id)}`}
      state={taskState(item, t, now, i18n.language, pending)}
      tone={status.status === "needs_you" && !pending ? "warning" : undefined}
      dimmed={status.status === "ended"}
      actions={actions}
      pending={pending !== undefined}
      onNavigate={(event) => {
        // A plain press opens the task chat where the list is; any other
        // keeps the link's own meaning, such as a new browser tab.
        if (onOpenTask && isPlainClick(event)) {
          event.preventDefault();
          onOpenTask(task.chat.id, task.title);
          return;
        }
        onNavigate?.();
      }}
    />
  );
}

function CheckRow({
  item,
  now,
  pending,
  onCancel,
}: {
  item: TaskListCheckItem;
  now: number;
  pending: Pending | undefined;
  onCancel: () => void;
}) {
  const { t, i18n } = useTranslation("chat");
  return (
    <Row
      {...withPending(rowView(item, t, now, i18n.language), t, pending)}
      actions={[
        {
          text: t("concierge.taskList.actions.cancel"),
          icon: <X className={actionIcon} aria-hidden />,
          onSelect: onCancel,
        },
      ]}
      pending={pending !== undefined}
    />
  );
}

/** A follow is named by what it follows, or by its service when that has no name. */
const followTitle = (item: TaskListFollowItem) => item.target || item.label;

function FollowRow({
  item,
  now,
  pending,
  onUnfollow,
}: {
  item: TaskListFollowItem;
  now: number;
  pending: Pending | undefined;
  onUnfollow: () => void;
}) {
  const { t, i18n } = useTranslation("chat");
  return (
    <Row
      {...withPending(rowView(item, t, now, i18n.language), t, pending)}
      actions={[
        {
          text: t("concierge.taskList.actions.unfollow"),
          icon: <X className={actionIcon} aria-hidden />,
          onSelect: onUnfollow,
        },
      ]}
      pending={pending !== undefined}
    />
  );
}

function RoutineRow({
  item,
  now,
  pending,
  onToggle,
  onDelete,
}: {
  item: TaskListRoutineItem;
  now: number;
  pending: Pending | undefined;
  onToggle: () => void;
  onDelete: () => void;
}) {
  const { t, i18n } = useTranslation("chat");
  return (
    <Row
      {...withPending(rowView(item, t, now, i18n.language), t, pending)}
      actions={[
        item.enabled
          ? {
              text: t("concierge.taskList.actions.pause"),
              icon: <Pause className={actionIcon} aria-hidden />,
              onSelect: onToggle,
            }
          : {
              text: t("concierge.taskList.actions.resume"),
              icon: <Play className={actionIcon} aria-hidden />,
              onSelect: onToggle,
            },
        {
          text: t("concierge.taskList.actions.delete"),
          icon: <Trash2 className={actionIcon} aria-hidden />,
          destructive: true,
          onSelect: onDelete,
        },
      ]}
      pending={pending !== undefined}
    />
  );
}

/**
 * The owner's daily briefs: when they come, paused or when the next comes.
 * One Pause covers every time, and it has no Delete: the Concierge changes
 * the times.
 */
function BriefRow({
  item,
  now,
  pending,
  onToggle,
}: {
  item: TaskListBriefItem;
  now: number;
  pending: Pending | undefined;
  onToggle: () => void;
}) {
  const { t, i18n } = useTranslation("chat");
  return (
    <Row
      {...withPending(rowView(item, t, now, i18n.language), t, pending)}
      actions={[
        item.enabled
          ? {
              text: t("concierge.taskList.actions.pause"),
              icon: <Pause className={actionIcon} aria-hidden />,
              onSelect: onToggle,
            }
          : {
              text: t("concierge.taskList.actions.resume"),
              icon: <Play className={actionIcon} aria-hidden />,
              onSelect: onToggle,
            },
      ]}
      pending={pending !== undefined}
    />
  );
}

/** A row action that waits for its confirmation. */
type Confirming =
  | { kind: "delete"; item: TaskListRoutineItem }
  | { kind: "unfollow"; item: TaskListFollowItem }
  | { kind: "stop"; item: TaskListTaskItem }
  | { kind: "cancel"; item: TaskListCheckItem };

/** The confirm dialog's words for `asked`. */
function confirmWords(
  t: TFunction<"chat">,
  asked: Confirming | null,
): { title: string; description: string; confirmLabel: string; cancelLabel?: string } {
  switch (asked?.kind) {
    case "unfollow":
      return {
        title: t("concierge.taskList.unfollowConfirm.title", { target: followTitle(asked.item) }),
        description: t("concierge.taskList.unfollowConfirm.description"),
        confirmLabel: t("concierge.taskList.actions.unfollow"),
      };
    case "stop":
      return {
        title: t("concierge.taskList.stopScheduled.title", { name: asked.item.task.title }),
        description: t("concierge.taskList.stopScheduled.description"),
        confirmLabel: t("concierge.taskList.actions.stop"),
      };
    case "cancel":
      return {
        title: t("concierge.taskList.cancelReminder.title", { name: asked.item.check.name }),
        description: t("concierge.taskList.cancelReminder.description"),
        confirmLabel: t("concierge.taskList.cancelReminder.confirm"),
        cancelLabel: t("concierge.taskList.cancelReminder.keep"),
      };
    default:
      return {
        title: t("concierge.taskList.deleteRoutine.title", { name: asked?.item.name ?? "" }),
        description: t("concierge.taskList.deleteRoutine.description"),
        confirmLabel: t("concierge.taskList.actions.delete"),
      };
  }
}

export const itemKey = (item: TaskListItem) =>
  item.kind === "task"
    ? `task:${item.task.id}`
    : item.kind === "check"
      ? `check:${item.check.id}`
      : item.kind === "follow"
        ? `follow:${item.source}:${item.target}`
        : item.kind === "brief"
          ? "brief"
          : `routine:${item.id}`;

/** Three placeholder rows while the first read is on its way, so the panel is never blank. */
function LoadingRows() {
  const { t } = useTranslation("chat");
  return (
    <div role="status" aria-label={t("concierge.taskList.loading")} className="px-4 pb-6 pt-4">
      <Skeleton className="mb-2 ml-3 h-3 w-20" />
      <div className="divide-y divide-border overflow-hidden rounded-12 border border-border bg-surface">
        {[0, 1, 2].map((row) => (
          <div key={row} className="flex min-h-12 items-center gap-3 px-3 py-2">
            <Skeleton className="size-4 rounded-full" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-3 w-2/3" />
              <Skeleton className="h-2.5 w-1/3" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * A Concierge chat's task list: one list of groups, Needs you, Active, Later,
 * Scheduled and Ended, each a titled card of rows, with an empty group left
 * out. Ended starts open, folds on its heading, and shows the newest rows first. Each row's ⋯
 * menu holds its few actions; Delete and Unfollow ask first, and the rest apply at once
 * and show pending until the list reads again. It reads again whenever the
 * server says something in it changed.
 */
export function TaskList({
  chatId,
  onNavigate,
  onOpenTask,
}: {
  chatId: string;
  /** Called as a row's link leaves the list for its task chat's page. */
  onNavigate?: () => void;
  /** Opens a task chat beside the chat, in the side pane's tab for it. */
  onOpenTask?: (taskChatId: string, name: string) => void;
}) {
  const { t } = useTranslation("chat");
  const [endedOpen, setEndedOpen] = useState(true);
  // Older ended rows "Show more" read, past the first page, and the next page's cursor.
  const [older, setOlder] = useState<{ items: TaskListItem[]; cursor: string | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // The rows whose action is under way, by their key.
  const [pending, setPending] = useState<ReadonlyMap<string, Pending>>(new Map());
  // The action that waits for its confirmation: none is undone from the
  // list. A scheduled task's Stop ends its schedule too; a one-off task's is
  // undone by writing in its chat, so it does not ask.
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const { data, isError, reread } = useChatTaskList(chatId);
  // A re-read that changes the first page of ended rows may move rows across
  // the pages read before it: they go, and Show more reads on from the new
  // first page. A re-read with the same ended rows in the same order keeps them.
  const endedGroup = data?.groups.find((group) => group.key === "ended");
  const endedFirstPage = endedGroup
    ? [...endedGroup.items.map(itemKey), endedGroup.nextCursor ?? ""].join("\n")
    : null;
  const firstPageRead = useRef(endedFirstPage);
  firstPageRead.current = endedFirstPage;
  useEffect(() => {
    if (endedFirstPage !== null) setOlder(null);
  }, [endedFirstPage]);
  // Times count down by the minute.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  // A pressed Stop or Mark as done stays pending until the task chat has ended.
  useEffect(() => {
    if (!data || ![...pending.values()].some((what) => UNTIL_ENDED.has(what))) return;
    const tasks = new Map(
      data.groups.flatMap((group) =>
        group.items.flatMap((item) =>
          item.kind === "task" ? [[itemKey(item), item] as const] : [],
        ),
      ),
    );
    const left = new Map(
      [...pending].filter(([key, what]) => {
        if (!UNTIL_ENDED.has(what)) return true;
        const item = tasks.get(key);
        return (
          item !== undefined &&
          parseTaskStatus(item.task.status, item.task.endReason).status !== "ended"
        );
      }),
    );
    if (left.size !== pending.size) setPending(left);
  }, [data, pending]);

  const settle = (key: string) =>
    setPending((current) => {
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  /**
   * Runs one row action: the row shows `what` at once, and lets go once the
   * list read after it is in, or at once when it fails. A Stop or a Mark as
   * done lets go only when the task reads as ended.
   */
  const act = (
    item: TaskListItem,
    what: Pending,
    path: string,
    init: { method: "POST" | "DELETE"; json?: unknown },
    failed: string,
  ) => {
    const key = itemKey(item);
    setPending((current) => new Map(current).set(key, what));
    void fetchJson<unknown>(`${listUrl(chatId)}/${path}`, { ...init, fallback: failed }).then(
      async () => {
        await reread();
        if (!UNTIL_ENDED.has(what)) settle(key);
      },
      (error: Error) => {
        settle(key);
        toast.error(error.message);
      },
    );
  };
  const stop = (item: TaskListTaskItem) =>
    act(
      item,
      "stopping",
      `${encodeURIComponent(item.task.id)}/stop`,
      { method: "POST" },
      t("concierge.taskList.failed.stop"),
    );
  const markDone = (item: TaskListTaskItem) =>
    act(
      item,
      "finishing",
      `${encodeURIComponent(item.task.id)}/done`,
      { method: "POST" },
      t("concierge.taskList.failed.markDone"),
    );
  const cancel = (item: TaskListCheckItem) =>
    act(
      item,
      "cancelling",
      `checks/${encodeURIComponent(item.check.id)}/cancel`,
      { method: "POST" },
      t("concierge.taskList.failed.cancel"),
    );
  const unfollow = (item: TaskListFollowItem) =>
    act(
      item,
      "unfollowing",
      "follows/unfollow",
      { method: "POST", json: { source: item.source, target: item.target } },
      t("concierge.taskList.failed.unfollow"),
    );
  const toggle = (item: TaskListRoutineItem) =>
    act(
      item,
      item.enabled ? "pausing" : "resuming",
      `routines/${encodeURIComponent(item.id)}/${item.enabled ? "pause" : "resume"}`,
      { method: "POST" },
      t(item.enabled ? "concierge.taskList.failed.pause" : "concierge.taskList.failed.resume"),
    );
  const toggleBrief = (item: TaskListBriefItem) =>
    act(
      item,
      item.enabled ? "pausing" : "resuming",
      `brief/${item.enabled ? "pause" : "resume"}`,
      { method: "POST" },
      t(
        item.enabled
          ? "concierge.taskList.failed.pauseBrief"
          : "concierge.taskList.failed.resumeBrief",
      ),
    );
  const remove = (item: TaskListRoutineItem) =>
    act(
      item,
      "deleting",
      `routines/${encodeURIComponent(item.id)}`,
      { method: "DELETE" },
      t("concierge.taskList.failed.delete"),
    );

  if (isError) {
    return (
      <p className="px-4 py-6 text-center text-aux text-muted-foreground">
        {t("concierge.taskList.loadFailed")}
      </p>
    );
  }
  if (!data) return <LoadingRows />;
  const showMore = (cursor: string) => {
    setLoadingMore(true);
    const readFrom = firstPageRead.current;
    fetchJson<TaskListResponse>(readUrl(chatId, cursor), {
      fallback: t("concierge.taskList.loadFailed"),
    })
      .then(
        (page) => {
          // The first page was read again meanwhile: this page may not follow it.
          if (firstPageRead.current !== readFrom) return;
          const ended = page.groups.find((group) => group.key === "ended");
          setOlder((current) => ({
            items: [...(current?.items ?? []), ...(ended?.items ?? [])],
            cursor: ended?.nextCursor ?? null,
          }));
        },
        (error: Error) => toast.error(error.message),
      )
      .finally(() => setLoadingMore(false));
  };
  const row = (item: TaskListItem) => {
    const key = itemKey(item);
    switch (item.kind) {
      case "task":
        return (
          <TaskRow
            key={key}
            item={item}
            now={now}
            pending={pending.get(key)}
            onStop={() => (item.schedule ? setConfirming({ kind: "stop", item }) : stop(item))}
            onDone={() => markDone(item)}
            onNavigate={onNavigate}
            onOpenTask={onOpenTask}
          />
        );
      case "check":
        return (
          <CheckRow
            key={key}
            item={item}
            now={now}
            pending={pending.get(key)}
            onCancel={() => setConfirming({ kind: "cancel", item })}
          />
        );
      case "follow":
        return (
          <FollowRow
            key={key}
            item={item}
            now={now}
            pending={pending.get(key)}
            onUnfollow={() => setConfirming({ kind: "unfollow", item })}
          />
        );
      case "routine":
        return (
          <RoutineRow
            key={key}
            item={item}
            now={now}
            pending={pending.get(key)}
            onToggle={() => toggle(item)}
            onDelete={() => setConfirming({ kind: "delete", item })}
          />
        );
      case "brief":
        return (
          <BriefRow
            key={key}
            item={item}
            now={now}
            pending={pending.get(key)}
            onToggle={() => toggleBrief(item)}
          />
        );
    }
  };

  return (
    <TooltipProvider delayDuration={500}>
      {data.groups.length === 0 ? (
        <p className="px-4 py-6 text-center text-ui text-muted-foreground">
          {t("concierge.taskList.empty")}
        </p>
      ) : (
        <div className="flex flex-col gap-5 px-4 pb-6 pt-4">
          {data.groups.map((group) => {
            const folds = group.key === "ended";
            const open = !folds || endedOpen;
            const heading = t(`concierge.taskList.groups.${group.key satisfies TaskListGroupKey}`);
            // The first page, then the older pages read since, each row once.
            const firstPage = new Set(group.items.map(itemKey));
            const items = folds
              ? [
                  ...group.items,
                  ...(older?.items ?? []).filter((item) => !firstPage.has(itemKey(item))),
                ]
              : group.items;
            const total = group.total ?? items.length;
            const cursor = older ? older.cursor : (group.nextCursor ?? null);
            const more = folds && cursor ? total - items.length : 0;
            return (
              <section key={group.key} aria-label={heading} data-task-list-group={group.key}>
                {folds ? (
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setEndedOpen((value) => !value)}
                    className="mb-2 flex items-center gap-1 px-3 text-aux text-muted-foreground outline-none outline-1 -outline-offset-1 outline-transparent transition-colors hover:text-foreground focus-visible:outline-solid focus-visible:outline-ring/50"
                  >
                    <ChevronDown
                      className={cn("size-3 shrink-0 transition-transform", !open && "-rotate-90")}
                      aria-hidden
                    />
                    {heading} <span className="tabular-nums text-subtle-foreground">{total}</span>
                  </button>
                ) : (
                  <h3 className="mb-2 px-3 text-aux text-muted-foreground">{heading}</h3>
                )}
                {open ? (
                  <ul className="divide-y divide-border overflow-hidden rounded-12 border border-border bg-surface">
                    {items.map(row)}
                    {more > 0 ? (
                      <li>
                        <button
                          type="button"
                          disabled={loadingMore}
                          onClick={() => cursor && showMore(cursor)}
                          className="flex min-h-10 w-full items-center justify-center text-aux text-muted-foreground outline-none outline-1 -outline-offset-1 outline-transparent transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-solid focus-visible:outline-ring/50"
                        >
                          {t("concierge.taskList.showMore", { count: Math.min(more, ENDED_PAGE) })}
                        </button>
                      </li>
                    ) : null}
                  </ul>
                ) : null}
              </section>
            );
          })}
        </div>
      )}
      <RomeConfirmDialog
        open={confirming !== null}
        destructive
        {...confirmWords(t, confirming)}
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          const asked = confirming;
          setConfirming(null);
          if (asked?.kind === "delete") remove(asked.item);
          if (asked?.kind === "unfollow") unfollow(asked.item);
          if (asked?.kind === "stop") stop(asked.item);
          if (asked?.kind === "cancel") cancel(asked.item);
        }}
      />
    </TooltipProvider>
  );
}
