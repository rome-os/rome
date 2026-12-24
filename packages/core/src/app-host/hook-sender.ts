// Whom the work of an app's turn hook acts for. Contract: docs/design/access.md.

import type { SessionActor } from "../access/session-actor.js";
import { isLimitedTier, type TurnOrigin } from "../agent/index.js";
import { asWorkOf } from "../apps/hook-loader.js";

/**
 * Runs `fn`, an app hook's handler for a turn that `origin` started, so that
 * the agents and actions it runs keep the turn's sender: what the hook passes
 * on may be their words. After the guardian's turn, or one that the team or
 * Rome started for no one person, they are Rome's own work. After any other
 * turn for no one, such as one a mail started, they act for a caller that
 * names no one, which the device actions refuse.
 */
export function asWorkAfter<T>(origin: TurnOrigin, fn: () => T): T {
  return asWorkOf(senderOf(origin), fn);
}

function senderOf({ actor, tier }: TurnOrigin): SessionActor | undefined {
  if (actor) return actor.kind === "guardian" ? undefined : (actor as SessionActor);
  return isLimitedTier(tier) ? { kind: "anonymous" } : undefined;
}
