// Rome's own routines: the ones core makes to run each owner's daily briefs.
// Each carries out a record kept elsewhere, so none is the guardian's to
// pause, rename or delete as a routine. The Routines page shows them
// read-only, and the Tasks list shows the daily briefs as what they are.
// docs/domains/chats.md#task-list

import { BRIEF_KEY_PREFIX, HELD_BRIEF_KEY_PREFIX } from "./synced-routine-key.js";

/** What a routine of Rome's own carries out. */
export type SystemRoutineKind = "brief";

/** What the routine with this key carries out, or null when it is no routine of Rome's own. */
export function systemRoutineOf(key: string | null | undefined): SystemRoutineKind | null {
  return key?.startsWith(BRIEF_KEY_PREFIX) || key?.startsWith(HELD_BRIEF_KEY_PREFIX)
    ? "brief"
    : null;
}

/** Why the generic routine controls refuse a routine of Rome's own, or null when they do not. */
export function systemRoutineRefusal(key: string | null | undefined): string | null {
  return systemRoutineOf(key)
    ? "This is one of Rome's own routines, not a routine to change here. It runs someone's daily briefs: pause or resume them with the Daily briefs row in their main chat's Tasks, or change them, times too, with brief_configure in their own Concierge chat."
    : null;
}
