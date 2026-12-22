// A Concierge chat's task list: everything that runs for the chat, gathered
// from the reads that already decide it. Task chats bring their derived
// status, checks and schedules come from the routines the Concierge made,
// follows from the owner's following, routines from their `chat_id`: those
// of the chat and those of its task chats, and the daily briefs from the
// owner's brief routine. Nothing here decides a status.
// docs/domains/chats.md#task-list

import { dailyClockTimes } from "@rome/api-types/daily-clock-times";
import {
  type TaskListBriefItem,
  type TaskListCheckItem,
  type TaskListFollowItem,
  type TaskListResponse,
  type TaskListRoutineItem,
  type TaskListTaskItem,
  type TaskListTrigger,
  type TaskListParts,
  groupTaskPanel,
  pageTaskList,
} from "@rome/api-types/task-list";
import type { ConciergeTaskDto } from "@rome/api-types/concierge";
import type { RoutineRunsRepository } from "../db/repositories/routine-runs.js";
import { type RoutinesRepository, toRoutine } from "../db/repositories/routines.js";
import { RESUME_SESSION_ACTION } from "../routines/defer.js";
import type { RoutineEngine } from "../routines/engine.js";
import type { Routine } from "../routines/types.js";
import { createLogger } from "../logger.js";
import { BRIEF_ACTION, briefRoutineKey } from "./brief-schedules.js";
import { CONCIERGE_DIGEST_ACTION } from "./following.js";
import { CONCIERGE_FOLLOW_ACTION, type ConciergeFollowing } from "./service-follows.js";
import type { TaskChecks } from "./task-checks.js";
import { CONCIERGE_TASK_RUN_ACTION, scheduleOfRoutine } from "./task-schedule.js";
import { mainChatIdOf } from "./main-chat.js";
import { inOwnersChatPanel } from "./tasks.js";
import type { ConciergeOwner } from "../webchat/owner.js";

const log = createLogger("concierge-task-list");

/** How long changes are gathered before the list is told, so a burst tells it once. */
const CHANGE_SETTLE_MS = 150;

/** The routines a chat's list shows apart, or never: checks, task schedules, follows and digests. */
const NOT_A_CHAT_ROUTINE = new Set([
  RESUME_SESSION_ACTION,
  CONCIERGE_TASK_RUN_ACTION,
  CONCIERGE_FOLLOW_ACTION,
  CONCIERGE_DIGEST_ACTION,
]);

export interface ChatTaskListDeps {
  /** One chat's task rows of its owner, every open one and the ended ones of the last week. */
  tasks: {
    listForChatPanel(owner: ConciergeOwner, chatId: string): Promise<ConciergeTaskDto[]>;
    repo: {
      onChange(
        listener: (task: {
          row: { id: string };
          owner: string;
          conciergeChat: { id: string; onConnection?: true };
        }) => void,
      ): () => void;
      /** Which of `chatIds` are the chat's task chats, each with its task, ended or not. */
      taskChatsAmong(
        chatIds: readonly string[],
        conciergeChatId: string,
        owner: ConciergeOwner,
      ): Promise<Array<{ chatId: string; task: { id: string; title: string } }>>;
    };
  };
  checks?: Pick<TaskChecks, "inChatForApi">;
  following?: () => Pick<ConciergeFollowing, "followsIn" | "onChange"> | null;
  routines: Pick<RoutinesRepository, "findWithChat" | "listRoutines" | "findById" | "findByKey">;
  routineRuns: Pick<RoutineRunsRepository, "findLatestByRoutineIds">;
  routineEngine: Pick<RoutineEngine, "onChange">;
}

/** A routine's trigger as its row says it. */
function triggerOf(routine: Routine): TaskListTrigger {
  const trigger = routine.trigger;
  if (trigger.type === "schedule") {
    return {
      type: "schedule",
      localTime: trigger.localTime,
      rrule: trigger.rrule?.trim() || null,
      date: trigger.date ?? null,
      tzid: trigger.tzid,
      tzMode: trigger.tzMode,
    };
  }
  if (trigger.type === "event-bus") return { type: "event-bus", eventName: trigger.eventName };
  return { type: "manual" };
}

/** A one-off that fired and has no run to come: it is spent, and shows nowhere. */
function spent(routine: Routine): boolean {
  return (
    routine.trigger.type === "schedule" &&
    Boolean(routine.trigger.date) &&
    routine.lastFiredAt !== undefined &&
    routine.nextRunAt === undefined
  );
}

/** What a burst of changes told a chat's list, as {@link ChatTaskList.watch} says it. */
export interface TaskListChange {
  /** A follow was among what changed. */
  follows: boolean;
  /** The tasks that changed, any of the owner's. */
  taskIds: string[];
  /** Whether what the chat's list shows may have changed. */
  list: boolean;
}

export class ChatTaskList {
  constructor(private readonly deps: ChatTaskListDeps) {}

  /**
   * Everything that runs for Concierge chat `chatId` of owner `owner`, in its
   * groups, as `viewer` reads it: the owner's daily briefs show only to them.
   */
  async read(
    chatId: string,
    owner: ConciergeOwner,
    page: { endedBefore?: string; viewer?: string | null } = {},
  ): Promise<TaskListResponse> {
    const parts = await this.parts(chatId, owner, page.viewer);
    return { chatId, groups: pageTaskList(groupTaskPanel(parts), page.endedBefore) };
  }

  /**
   * The rows of chat `chatId`'s list, before grouping, as `viewer` reads it:
   * what its row actions may act on.
   */
  async parts(
    chatId: string,
    owner: ConciergeOwner,
    viewer?: string | null,
  ): Promise<TaskListParts> {
    const [mine, checks, follows, routines, briefs] = await Promise.all([
      this.deps.tasks.listForChatPanel(owner, chatId),
      this.deps.checks?.inChatForApi(chatId) ?? Promise.resolve([]),
      this.followsIn(chatId, owner),
      this.routinesIn(chatId, owner),
      this.briefsIn(chatId, owner, viewer),
    ]);
    const schedules = await this.schedulesOf(mine.map((task) => task.id));
    const taskIds = new Set(mine.map((task) => task.id));
    const taskItems: TaskListTaskItem[] = mine.map((task) => {
      // Checks come soonest first, so the first is the one the row shows.
      const check = checks.find((found) => found.taskId === task.id);
      return {
        kind: "task",
        task,
        schedule: schedules.get(task.id) ?? null,
        check: check ? { id: check.id, at: check.at, recurring: check.recurring === true } : null,
      };
    });
    const checkItems: TaskListCheckItem[] = checks
      .filter((check) => !check.taskId || !taskIds.has(check.taskId))
      .map((check) => ({ kind: "check", check: { ...check, taskTitle: null } }));
    return { tasks: taskItems, checks: checkItems, follows, routines, briefs };
  }

  /**
   * The owner's daily briefs, as a row of their main chat's list: only there,
   * since the briefs come to it, and only when the owner reads it, since
   * pausing them is the owner's choice. None before the brief routine exists,
   * or for an owner who kept an older digest schedule.
   */
  private async briefsIn(
    chatId: string,
    owner: ConciergeOwner,
    viewer: string | null | undefined,
  ): Promise<TaskListBriefItem[]> {
    if (viewer !== owner || chatId !== mainChatIdOf(owner)) return [];
    const routine = await this.deps.routines.findByKey(briefRoutineKey(owner));
    if (!routine || routine.actionName !== BRIEF_ACTION) return [];
    const { trigger } = routine;
    if (trigger.type !== "schedule" || !trigger.rrule || trigger.date) return [];
    let times: string[] | null;
    try {
      times = dailyClockTimes(trigger.rrule, trigger.localTime);
    } catch {
      times = null;
    }
    if (!times?.length) return [];
    return [
      {
        kind: "brief",
        times,
        enabled: routine.enabled,
        nextAt: routine.enabled ? (routine.nextRunAt?.getTime() ?? null) : null,
      },
    ];
  }

  private async followsIn(chatId: string, owner: ConciergeOwner): Promise<TaskListFollowItem[]> {
    const following = this.deps.following?.();
    if (!following?.followsIn) return [];
    try {
      return await following.followsIn(chatId, owner);
    } catch (error) {
      // The rest of the list still shows when the follows cannot be read.
      log.warn("failed to read the follows of a chat", {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  private async schedulesOf(
    taskIds: readonly string[],
  ): Promise<Map<string, TaskListTaskItem["schedule"]>> {
    const out = new Map<string, TaskListTaskItem["schedule"]>();
    if (taskIds.length === 0) return out;
    const wanted = new Set(taskIds);
    for (const routine of await this.deps.routines.listRoutines()) {
      if (!routine.enabled) continue;
      const schedule = scheduleOfRoutine(routine);
      if (!schedule || !wanted.has(schedule.taskId)) continue;
      out.set(schedule.taskId, { at: schedule.at, days: schedule.days ?? null });
    }
    return out;
  }

  /**
   * The routines of chat `chatId` and of its task chats. Only the chats
   * other routines work for are looked up as task chats, never the owner's
   * whole task history. A task chat's routine names its task, whoever it
   * works for.
   */
  private async routinesIn(chatId: string, owner: ConciergeOwner): Promise<TaskListRoutineItem[]> {
    const shown = (await this.deps.routines.findWithChat())
      .map((row) => ({ row, routine: toRoutine(row) }))
      .filter(({ routine }) => !NOT_A_CHAT_ROUTINE.has(routine.actionName) && !spent(routine));
    const elsewhere = shown.flatMap(({ row }) =>
      row.chatId && row.chatId !== chatId ? [row.chatId] : [],
    );
    const taskChats = new Map(
      (await this.deps.tasks.repo.taskChatsAmong(elsewhere, chatId, owner)).map(
        (taskChat) => [taskChat.chatId, taskChat.task] as const,
      ),
    );
    const fromTask = new Map<string, { id: string; title: string }>();
    const routines = shown.flatMap(({ row, routine }) => {
      if (row.chatId === chatId) return [routine];
      const task = taskChats.get(row.chatId ?? "");
      if (!task) return [];
      fromTask.set(routine.id, task);
      return [routine];
    });
    const latest = await this.deps.routineRuns.findLatestByRoutineIds(
      routines.map((routine) => routine.id),
    );
    return routines.map((routine) => {
      const run = latest.get(routine.id);
      return {
        kind: "routine",
        id: routine.id,
        name: routine.name,
        trigger: triggerOf(routine),
        enabled: routine.enabled,
        nextRunAt: routine.enabled ? (routine.nextRunAt?.getTime() ?? null) : null,
        lastRun: run ? { status: run.status, firedAt: run.firedAt.getTime() } : null,
        createdAt: routine.createdAt.getTime(),
        ...(fromTask.has(routine.id) ? { fromTask: fromTask.get(routine.id) } : {}),
      };
    });
  }

  /**
   * Calls `changed` whenever something chat `chatId`'s list holds may have
   * changed: one of its owner's tasks, a routine of the chat or of one of
   * its task chats, one that is a check or a schedule, a follow, or the
   * owner's daily briefs. A burst
   * calls it once, saying whether a follow was among what changed, which
   * tasks changed, and whether the list may have. Returns the unsubscribe.
   */
  watch(
    chatId: string,
    owner: ConciergeOwner,
    changed: (what: TaskListChange) => void,
  ): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    let follows = false;
    let list = false;
    const taskIds = new Set<string>();
    // Whether each task was in this chat's list when it last changed. A task
    // seen for the first time may have just left the list, so it counts as
    // the list's change until that is known.
    const shown = new Map<string, boolean>();
    const tell = (what: { list: boolean; taskId?: string; follows?: boolean }) => {
      if (what.list) list = true;
      if (what.taskId) taskIds.add(what.taskId);
      if (what.follows) follows = true;
      if (closed || timer) return;
      timer = setTimeout(() => {
        timer = null;
        const told = { follows, taskIds: [...taskIds], list };
        follows = false;
        list = false;
        taskIds.clear();
        if (!closed) changed(told);
      }, CHANGE_SETTLE_MS);
    };
    const listChange = () => tell({ list: true });
    const stops = [
      this.deps.tasks.repo.onChange((task) => {
        const now = inOwnersChatPanel(task.owner, task.conciergeChat, chatId, owner);
        const before = shown.get(task.row.id);
        // Another member's task counts only where the chat shows it.
        if (task.owner !== owner && !now && !before) return;
        shown.set(task.row.id, now);
        tell({ taskId: task.row.id, list: now || before !== false });
      }),
      this.deps.routineEngine.onChange((routineId) => {
        void this.deps.routines
          .findById(routineId)
          .then(async (row) => {
            // A deleted routine may have been this chat's: tell it.
            if (!row) return listChange();
            const routine = toRoutine(row);
            if (this.concerns(routine, row.chatId, chatId, owner)) return listChange();
            if (row.chatId && !NOT_A_CHAT_ROUTINE.has(routine.actionName)) {
              const taskChats = await this.deps.tasks.repo.taskChatsAmong(
                [row.chatId],
                chatId,
                owner,
              );
              if (taskChats.length > 0) listChange();
            }
          })
          .catch(listChange);
      }),
      this.deps.following?.()?.onChange?.(() => tell({ list: true, follows: true })) ?? (() => {}),
    ];
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      for (const stop of stops) stop();
    };
  }

  /** Whether a change of `routine` may change chat `chatId`'s list, which `owner` owns. */
  private concerns(
    routine: Routine,
    routineChat: string | null,
    chatId: string,
    owner: ConciergeOwner,
  ): boolean {
    if (routine.actionName === CONCIERGE_TASK_RUN_ACTION) return true;
    if (routine.key === briefRoutineKey(owner)) return chatId === mainChatIdOf(owner);
    if (routine.actionName === RESUME_SESSION_ACTION) {
      return (routine.args as Record<string, unknown>).threadId === chatId;
    }
    return routineChat === chatId && !NOT_A_CHAT_ROUTINE.has(routine.actionName);
  }
}
