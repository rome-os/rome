import type { TaskListGroup, TaskListTaskItem } from "@rome/api-types/task-list";

const TASKS_SHOWN = 6;

/**
 * The task chats worth a glance, in the task list's own order: the first six
 * of those that need their owner, those under way, those that check back later
 * and the scheduled ones between their runs. An ended task is not one.
 */
export function quickTasks(groups: readonly TaskListGroup[]): TaskListTaskItem[] {
  const tasksIn = (key: TaskListGroup["key"]) =>
    groups
      .filter((group) => group.key === key)
      .flatMap((group) => group.items)
      .filter((item): item is TaskListTaskItem => item.kind === "task");
  return [
    ...tasksIn("needs_you"),
    ...tasksIn("active"),
    ...tasksIn("later"),
    ...tasksIn("scheduled"),
  ].slice(0, TASKS_SHOWN);
}
