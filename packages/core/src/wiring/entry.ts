// Joins Access's answer for an account to Participation's entry, which neither
// context may import from the other (docs/domains/participation.md#entry).

import {
  type AccountEntry,
  type AccountEntryDeps,
  accountEntry,
} from "../access/application/account-entry.js";
import type { CommunityActor } from "../access/session-actor.js";
import type { TeamActor } from "../access/team.js";
import type { Entry, EntryPort } from "../participation/entry.js";

/** Access's answer as Participation's entry. A community account is let in as
 *  itself, so the work it starts runs as that account. */
export function entryOfAccount(answer: AccountEntry): Entry<TeamActor | CommunityActor> {
  return answer.kind === "community" ? { kind: "entered", person: answer.account } : answer;
}

/** {@link accountEntry} as the entry Participation asks once for each message,
 *  command and press. */
export function accountEntryPort(deps: AccountEntryDeps): EntryPort<TeamActor | CommunityActor> {
  const enter = accountEntry(deps);
  return { enter: async (account) => entryOfAccount(await enter(account)) };
}
