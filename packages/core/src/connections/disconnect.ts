// Disconnecting one connection, as the Connections page's Disconnect and the
// agent tool `system:disconnect_service` (agent-tools.ts) both do. Vocabulary:
// docs/design/connections.md.

import type { ConnectionRegistry } from "./registry.js";
import type { SetupManager } from "./setup/manager.js";
import type { Connection } from "./types.js";

export type DisconnectOutcome =
  | { status: "not-found" }
  /** `warning` is set when the platform may still hold Rome's access. */
  | { status: "disconnected"; connection: Connection; warning?: string };

/**
 * Ends the connection with `connectionId` as the Connections page's
 * Disconnect does, whatever its kind: the access Rome keeps outside the
 * connection (a token file, `gh`'s login) is cleared with it, and a kind that
 * takes back its access at the platform does so first. When taking it back
 * fails, the outcome carries a warning to tell the guardian.
 *
 * A setup still running on the connection, such as a reconnect the guardian
 * left open, is cancelled first, so it cannot bring the access back after the
 * disconnect. A fix that finished on another account as the cancel landed
 * ended this connection and started one to that account; the disconnect ends
 * that one, since it is the access the guardian asked to take away, as it
 * does when that fix finished before the disconnect came.
 */
export async function disconnectConnection(
  registry: Pick<ConnectionRegistry, "all" | "disconnect" | "inPlaceOf">,
  setups: Pick<SetupManager, "cancelActive"> | undefined,
  connectionId: string,
): Promise<DisconnectOutcome> {
  const current = registry.inPlaceOf(connectionId);
  const found = registry.all().find((c) => c.id === current);
  if (!found) return { status: "not-found" };
  let target = found.id;
  for (const grant of setups ? Object.keys(found.auth.grants()) : []) {
    const settled = await setups?.cancelActive(found.id, grant);
    if (
      settled?.status === "done" &&
      settled.grant.ended === found.id &&
      settled.grant.connectionId
    ) {
      target = settled.grant.connectionId;
    }
  }
  const connection = registry.all().find((c) => c.id === target);
  // Another disconnect, such as a second click, ended it during the cancel.
  if (!connection) return { status: "disconnected", connection: found };
  const ended = await registry.disconnect(connection.id);
  return { status: "disconnected", connection, ...accessKept(ended) };
}

/** The warning a disconnect answers with when the platform may still hold
 *  Rome's access. */
export function accessKept(ended: { notTakenBack?: string }): { warning?: string } {
  return ended.notTakenBack
    ? {
        warning: `Disconnected in Rome, but the service may still hold Rome's access: ${ended.notTakenBack}. Remove Rome there too.`,
      }
    : {};
}
