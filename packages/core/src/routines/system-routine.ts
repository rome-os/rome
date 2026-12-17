// Rome's own routines: the ones core makes to watch a follow's events and
// run each owner's daily briefs. Each carries out a record kept elsewhere, so
// none is the guardian's to pause, rename or delete as a routine. A digest
// routine is not one of them: an owner whose custom schedule stayed on the
// digest path when briefs came in pauses and resumes it as a routine, since
// brief_configure only turns it off. The Routines page shows the daily briefs,
// read-only, and leaves a follow's routines out. The Tasks list shows a follow
// and the daily briefs as what they are.
// docs/domains/chats.md#task-list

import {
  BRIEF_KEY_PREFIX,
  FOLLOW_KEY_PREFIX,
  HELD_BRIEF_KEY_PREFIX,
} from "./synced-routine-key.js";

/** What a routine of Rome's own carries out. */
export type SystemRoutineKind = "follow" | "brief";

const KINDS: ReadonlyArray<readonly [string, SystemRoutineKind]> = [
  [FOLLOW_KEY_PREFIX, "follow"],
  [BRIEF_KEY_PREFIX, "brief"],
  [HELD_BRIEF_KEY_PREFIX, "brief"],
];

/**
 * Whether the Routines page lists Rome's own routines of a kind. Listed ones
 * are read-only there; a follow's are left out, since its routine is how one
 * raw event reaches it.
 */
export function listedOnRoutinesPage(kind: SystemRoutineKind): boolean {
  return kind === "brief";
}

/** What the routine with this key carries out, or null when it is no routine of Rome's own. */
export function systemRoutineOf(key: string | null | undefined): SystemRoutineKind | null {
  if (!key) return null;
  return KINDS.find(([prefix]) => key.startsWith(prefix))?.[1] ?? null;
}

const WHERE: Record<SystemRoutineKind, string> = {
  follow:
    "It watches what someone follows: change or end the follow with core:concierge_following_configure, or Unfollow on its row in the chat's Tasks.",
  brief:
    "It runs someone's daily briefs: pause or resume them with the Daily briefs row in their main chat's Tasks, or change them, times too, with brief_configure in their own Concierge chat.",
};

/** Why the generic routine controls refuse a routine of Rome's own, or null when they do not. */
export function systemRoutineRefusal(key: string | null | undefined): string | null {
  const kind = systemRoutineOf(key);
  return kind
    ? `This is one of Rome's own routines, not a routine to change here. ${WHERE[kind]}`
    : null;
}
