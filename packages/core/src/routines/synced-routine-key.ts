// Keys of the routines core writes from the Concierge's own records: a task's
// schedule and the daily briefs. Every sync writes what such a routine
// runs and when again from those records, so only a rename sticks.

export const TASK_SCHEDULE_KEY_PREFIX = "concierge-task-schedule:";
export const BRIEF_KEY_PREFIX = "concierge-brief:";
export const HELD_BRIEF_KEY_PREFIX = "concierge-brief-held:";
/** The digest routines of earlier builds, which the daily briefs replace at boot. */
export const OLD_DIGEST_KEY_PREFIX = "concierge-digest:";

/** Whether core keeps the routine with this key in line with the Concierge's records. */
export function isSyncedRoutineKey(key: string | undefined): boolean {
  return (
    key !== undefined &&
    [TASK_SCHEDULE_KEY_PREFIX, BRIEF_KEY_PREFIX].some((prefix) => key.startsWith(prefix))
  );
}
