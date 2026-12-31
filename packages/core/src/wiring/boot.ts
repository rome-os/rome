/**
 * The boot passes over Rome's connections, and the channel each one that talks
 * has. Vocabulary: docs/domains/chats.md#account.
 */

import { MAIN_AGENT_ID } from "@rome/api-types/account-agents";
import type { HeldConnections } from "../connections/connection-layer/connections.js";
import { currentCallOf } from "../connections/connection-layer/old-calls.js";
import { recordGrantAccounts } from "../connections/grant-accounts.js";
import type { ConnectionRegistry } from "../connections/index.js";
import { convertOlderGrants } from "../connections/older-grants.js";
import { removeUnconnectedAccounts } from "../connections/unconnected-accounts.js";
import type { DrizzleDb } from "../db/index.js";
import type { ChannelRecordsRepository } from "../db/repositories/channel-records.js";
import type { ConnectedAccountsRepository } from "../db/repositories/connected-accounts.js";
import type { RoutinesRepository } from "../db/repositories/routines.js";
import { createLogger } from "../logger.js";

const log = createLogger("startup");

/**
 * Loads the connections, with what an earlier version saved of them brought to
 * today's form. No client starts and no provider is asked. A step that converts
 * what is saved belongs here, so that connections/upgrade.test.ts runs it.
 */
export async function loadConnections(
  grants: Parameters<typeof convertOlderGrants>[0],
  registry: ConnectionRegistry,
  held: HeldConnections,
  routines: Pick<RoutinesRepository, "deprecatedRewriteCalls">,
): Promise<void> {
  await convertOlderGrants(grants, registry);
  await registry.load({ deferCapabilities: true });
  // An account exists only while connected, so one an earlier version left
  // unconnected goes before any channel is recorded for it.
  await removeUnconnectedAccounts(registry);
  // A grant from before grants named their account learns it now, so the next
  // connect of that account is refused.
  await recordGrantAccounts(registry);
  // Routines saved under a tool's old global name move to the service's own tool,
  // once Rome can tell the account they are for.
  const recalled = await routines.deprecatedRewriteCalls((name, args) =>
    currentCallOf(held, (kind) => registry.getDescriptor(kind)?.oldCalls, name, args),
  );
  if (recalled.length > 0) log.info("old tool names on routines rewritten", { renamed: recalled });
}

/**
 * Record a channel for every Connection that has none. A Connection minted
 * after channels were recorded got its channel in the same transaction, so
 * this only reaches Connections from before. A connection kind held one Connection
 * then, so each takes its connection kind's own name. Each gets its connected
 * account too. Such an account answered as main before accounts took agents,
 * so one whose connection kind takes an agent keeps main, as migration 0081 kept it
 * for the channels recorded then. `domainOf` answers a Feishu
 * app's domain, and is asked only of a Connection that has no channel.
 */
export async function claimChannels(
  db: DrizzleDb,
  records: Pick<ChannelRecordsRepository, "claim" | "unclaimed" | "linkOf">,
  accounts: Pick<ConnectedAccountsRepository, "add">,
  connections: ReadonlyArray<{ id: string; connectionKind: string }>,
  domainOf: (connectionId: string) => Promise<string | undefined> = async () => undefined,
): Promise<void> {
  const unclaimed = records.unclaimed(connections);
  if (unclaimed.length === 0) return;
  const domains = await Promise.all(unclaimed.map((connection) => domainOf(connection.id)));
  const now = new Date();
  db.transaction((tx) => {
    for (const [i, connection] of unclaimed.entries()) {
      records.claim(tx, { ...connection, domain: domains[i] }, now, {
        id: connection.connectionKind,
      });
      const agent = records.linkOf(connection.connectionKind) === null ? null : MAIN_AGENT_ID;
      accounts.add(tx, connection.id, agent);
    }
  });
}

/**
 * Record the account each backed channel is, for channels recorded before
 * they knew it: the account its Connection's held grant reaches, once the
 * grant names it. A channel whose Connection holds no such grant stays
 * without one until a grant reports it.
 */
export async function recordChannelAccounts(
  db: DrizzleDb,
  records: Pick<ChannelRecordsRepository, "all" | "recordAccount">,
  grants: Pick<ConnectionRegistry, "grantOf">,
): Promise<void> {
  const unknown = records
    .all()
    .filter((record) => record.connectionId !== null && record.platformAccountId === null);
  if (unknown.length === 0) return;
  const accounts = await Promise.all(
    unknown.map(async (record) => {
      const grant = await grants.grantOf(record.connectionId!);
      return grant && grant.state !== "unauthorized" ? grant.reaches : undefined;
    }),
  );
  db.transaction((tx) => {
    for (const [i, record] of unknown.entries()) {
      const account = accounts[i];
      if (account) records.recordAccount(tx, record.connectionId!, account);
    }
  });
}
