// A saved routine may leave its account out while the service has one. It keeps that
// account when the person connects another.

import { type OnlyAccount, withAccountArgument } from "../apps/actions/account-argument.js";
import type { ActionRegistry } from "../apps/actions/types.js";
import type { HeldConnections } from "../connections/connection-layer/connections.js";
import type { ChannelRecordsRepository } from "../db/repositories/channel-records.js";
import type { RoutinesRepository } from "../db/repositories/routines.js";
import type { DrizzleTx } from "../db/index.js";
import type { RoutineEngine } from "../routines/engine.js";

interface Added {
  id: string;
  connectionKind: string;
  /** The platform its channel is on, if it has one. */
  platform?: string;
}

/** In the transaction that adds the connection `added`: when its service, or its platform,
 *  had one account until now, names that one in each routine that means it and names none. */
export function nameOnlyAccount(
  deps: {
    held: Pick<HeldConnections, "all" | "services">;
    channels: Pick<ChannelRecordsRepository, "sendersOn">;
    routines: Pick<RoutinesRepository, "nameOnlyAccount">;
    engine: Pick<RoutineEngine, "takeAccounts">;
    actions: Pick<ActionRegistry, "get">;
  },
  tx: DrizzleTx,
  added: Added,
): void {
  const service = deps.held.services().find(({ kind }) => kind === added.connectionKind)?.id;
  const accounts = deps.held
    .all()
    .filter((each) => each.service === service && each.connectionId !== added.id);
  // The channel of `added` is not recorded yet.
  const { platform } = added;
  const channels = platform === undefined ? null : deps.channels.sendersOn(platform);
  const only: OnlyAccount = {
    ...(service !== undefined && accounts.length === 1
      ? { ofService: { service, account: accounts[0].account } }
      : {}),
    ...(platform !== undefined && channels?.length === 1
      ? { onPlatform: { platform, channel: channels[0] } }
      : {}),
  };
  if (!only.ofService && !only.onPlatform) return;
  deps.engine.takeAccounts(
    deps.routines.nameOnlyAccount(tx, only.ofService, (name, args) =>
      withAccountArgument(deps.actions.get(name)?.inputSchema, args, only),
    ),
  );
}
