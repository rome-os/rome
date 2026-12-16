// What belongs to the guardian as a person, such as their personal data and
// their devices, which no one else reaches. Product rule:
// docs/product/access/between-concepts.md, requirement 5.

import type { SessionActor } from "./session-actor.js";

/**
 * Whether work for `actor` may reach what belongs to the guardian as a
 * person: the guardian's own work, and work no person started, which has no
 * actor. A member, a session that names no one, and every other actor may not.
 */
export function reachesGuardianOwn(actor: SessionActor | undefined): boolean {
  return actor === undefined || actor.kind === "guardian";
}

/** The error an action answers when {@link reachesGuardianOwn} refuses its turn. */
export const GUARDIAN_OWN_REFUSED =
  "guardian_only: Only the guardian reaches their own personal data and devices, and this " +
  "turn is for someone else, so nothing was read or changed. Say so plainly: the guardian " +
  "can ask Rome themselves.";
