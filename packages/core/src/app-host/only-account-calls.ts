// A saved routine may leave its account out while the service has one. It keeps that
// account when the person connects another.

import type { HeldConnections } from "../connections/connection-layer/connections.js";
import type { RoutinesRepository } from "../db/repositories/routines.js";
import type { DrizzleTx } from "../db/index.js";
import type { RoutineEngine } from "../routines/engine.js";

/** In the transaction that adds the connection `added`: when its service had one account
 *  until now, names that one in each routine of the service that names none. */
export function nameOnlyAccount(
  deps: {
    held: Pick<HeldConnections, "all" | "services">;
    routines: Pick<RoutinesRepository, "nameOnlyAccount">;
    engine: Pick<RoutineEngine, "takeAccounts">;
  },
  tx: DrizzleTx,
  added: { id: string; connectionKind: string },
): void {
  const service = deps.held.services().find(({ kind }) => kind === added.connectionKind)?.id;
  if (service === undefined) return;
  const before = deps.held
    .all()
    .filter((each) => each.service === service && each.connectionId !== added.id);
  if (before.length !== 1) return;
  deps.engine.takeAccounts(deps.routines.nameOnlyAccount(tx, service, before[0].account));
}
