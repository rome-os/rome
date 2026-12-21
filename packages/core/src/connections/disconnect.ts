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
 * disconnect.
 */
export async function disconnectConnection(
  registry: Pick<ConnectionRegistry, "all" | "disconnect">,
  setups: Pick<SetupManager, "cancelActive"> | undefined,
  connectionId: string,
): Promise<DisconnectOutcome> {
  const connection = registry.all().find((c) => c.id === connectionId);
  if (!connection) return { status: "not-found" };
  for (const grant of setups ? Object.keys(connection.auth.grants()) : []) {
    await setups?.cancelActive(connection.connectionKind, connection.id, grant);
  }
  // Another disconnect, such as a second click, ended it during the cancel.
  if (!registry.all().some((c) => c.id === connectionId)) {
    return { status: "disconnected", connection };
  }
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
