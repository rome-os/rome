// Rome's own routines: the ones core makes to collect a connection's mail,
// watch a follow's events, and run each owner's daily briefs. Each carries
// out a record kept elsewhere, so none is the guardian's to pause, rename or
// delete as a routine. A digest routine is not one of them: an owner whose
// custom schedule stayed on the digest path when briefs came in pauses and
// resumes it as a routine, since brief_configure only turns it off. The Routines page leaves them out, and the
// Tasks list shows a follow and the daily briefs as what they are.
// docs/domains/chats.md#task-list

import {
  BRIEF_KEY_PREFIX,
  FOLLOW_KEY_PREFIX,
  HELD_BRIEF_KEY_PREFIX,
  SOURCE_COLLECTOR_KEY_PREFIX,
} from "./synced-routine-key.js";

/** What a routine of Rome's own carries out. */
export type SystemRoutineKind = "collector" | "follow" | "brief";

const KINDS: ReadonlyArray<readonly [string, SystemRoutineKind]> = [
  [SOURCE_COLLECTOR_KEY_PREFIX, "collector"],
  [FOLLOW_KEY_PREFIX, "follow"],
  [BRIEF_KEY_PREFIX, "brief"],
  [HELD_BRIEF_KEY_PREFIX, "brief"],
];

/** What the routine with this key carries out, or null when it is no routine of Rome's own. */
export function systemRoutineOf(key: string | null | undefined): SystemRoutineKind | null {
  if (!key) return null;
  return KINDS.find(([prefix]) => key.startsWith(prefix))?.[1] ?? null;
}

const WHERE: Record<SystemRoutineKind, string> = {
  collector:
    "It collects a connected mailbox's mail for as long as the connection lasts: disconnect the account in Settings → Connections to stop it.",
  follow:
    "It watches what someone follows: change or end the follow with core:concierge_following_configure, or Unfollow on its row in the chat's Tasks.",
  brief:
    "It runs someone's daily briefs: pause, resume or move them with Pause or Resume on the Daily briefs row in their main chat's Tasks, or with brief_configure in their own Concierge chat.",
};

/** Why the generic routine controls refuse a routine of Rome's own, or null when they do not. */
export function systemRoutineRefusal(key: string | null | undefined): string | null {
  const kind = systemRoutineOf(key);
  return kind
    ? `This is one of Rome's own routines, not a routine to change here. ${WHERE[kind]}`
    : null;
}
