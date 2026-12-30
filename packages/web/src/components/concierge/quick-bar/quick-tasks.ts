import type { TaskListGroup, TaskListItem } from "@rome/api-types/task-list";

const ROWS_SHOWN = 6;
const GROUPS_SHOWN = ["needs_you", "active", "later", "scheduled"] as const;

/**
 * The rows of the task list worth a glance, in its own order: the first six of
 * what needs the owner, what is under way, what comes later and what is
 * scheduled. Ended tasks are left out.
 */
export function quickTasks(groups: readonly TaskListGroup[]): TaskListItem[] {
  return GROUPS_SHOWN.flatMap((key) =>
    groups.filter((group) => group.key === key).flatMap((group) => group.items),
  ).slice(0, ROWS_SHOWN);
}
