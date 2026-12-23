// Starting a connection's setup for one grant, as the Connections page's
// Connect does (`POST /api/connections/:id/grants/:name/setup`) and as core's
// connect card does in the chat. Vocabulary: docs/design/connections.md.

import { type AddedServices, alreadyConnectedAs } from "../added-services.js";
import { signInOf } from "../sign-in.js";
import type { ConnectionRegistry } from "../registry.js";
import {
  NoSetupError,
  type SetupManager,
  SetupRefusedError,
  type SetupStart,
  type SetupTarget,
} from "./manager.js";

/** What starting a setup comes to: the setup started or re-attached, or why
 *  none started, with the HTTP status the Connections page reads it as. */
export type SetupStartOutcome =
  | { status: "started"; started: SetupStart }
  | { status: "refused"; code: 400 | 404 | 409; error: string };

/**
 * Starts the setup for `grant` of what `idOrKind` addresses, or re-attaches to
 * the one running there. `idOrKind` is a connection id, to fix that
 * connection, or a connection kind, to connect a new one. `force` cancels a
 * live setup and starts a fresh one. A connection a failed removal left behind
 * is removed first and refused, so no setup connects into its old account.
 */
export async function startConnectionSetup(
  deps: {
    registry: ConnectionRegistry;
    manager: SetupManager;
    /** Whether Rome offers a kind of connection here. A start named by a kind
     *  it does not offer is refused; a reconnect by connection id is not. */
    offered: (connectionKind: string) => Promise<boolean>;
    /** Judges the new address a reconnect gives an added service. */
    addedServices?: Pick<AddedServices, "newAddress">;
  },
  request: {
    idOrKind: string;
    grant: string;
    force?: boolean;
    /** The new address of an added service, for a reconnect that changes it. */
    address?: string;
    /** The Rome Cloud account of the person who pressed Connect. */
    startedBy?: string;
    /** The dashboard origin Connect was pressed on, where the OAuth callback
     *  sends the guardian back when it lands on another origin. */
    returnOrigin?: string;
    /** The person who pressed Connect, as an owner key, when known. */
    owner?: string | null;
    /** The chat Connect was pressed in, when it was pressed in one. */
    fromChat?: string;
  },
): Promise<SetupStartOutcome> {
  const { registry, manager } = deps;
  const { idOrKind, grant, force = false, startedBy, returnOrigin } = request;
  const target = resolveTarget(registry, idOrKind);
  if (!target) return { status: "refused", code: 404, error: "Unknown connection." };
  if (!target.connectionId && !(await deps.offered(target.connectionKind))) {
    return { status: "refused", code: 404, error: "This kind of connection is not offered yet." };
  }
  // Checked before anything below touches the account, so a start for a
  // grant with no setup changes nothing.
  const descriptor = registry.getDescriptor(target.connectionKind);
  if (descriptor?.grant !== grant || !signInOf(descriptor).connect) {
    return { status: "refused", code: 404, error: "No setup for this grant." };
  }
  // A deprecated kind connects no new account. The grant write refuses one
  // too; this answers before the guardian gives anything.
  if (descriptor.deprecated && !target.connectionId) {
    return {
      status: "refused",
      code: 409,
      error: `${descriptor.label ?? target.connectionKind} is deprecated, so Rome connects no new one.`,
    };
  }
  let address: string | undefined;
  if (request.address !== undefined) {
    if (!target.connectionId || !descriptor.added || !deps.addedServices) {
      return { status: "refused", code: 400, error: "This connection has no address to change." };
    }
    const judged = deps.addedServices.newAddress(target.connectionKind, request.address);
    if (judged.status === "not_an_address") {
      return { status: "refused", code: 400, error: judged.message };
    }
    if (judged.status === "already_added") {
      return { status: "refused", code: 409, error: alreadyConnectedAs(judged.name) };
    }
    address = judged.address;
  }
  try {
    const started = await manager.start(target, grant, {
      force,
      ...(startedBy ? { startedBy } : {}),
      ...(address ? { address } : {}),
      ...(returnOrigin ? { returnOrigin } : {}),
      origin: {
        owner: request.owner ?? null,
        ...(request.fromChat ? { chatId: request.fromChat } : {}),
      },
    });
    return { status: "started", started };
  } catch (err) {
    if (err instanceof NoSetupError) {
      return { status: "refused", code: 404, error: "No setup for this grant." };
    }
    // An account that connects again starts fresh, so the card of a
    // disconnected account offers no setup into it. Its card goes on the next
    // refresh, and the connection kind's own Connect starts the new account.
    if (err instanceof SetupRefusedError) {
      return { status: "refused", code: 409, error: err.message };
    }
    throw err;
  }
}

/** Resolve what a setup start addresses: a connection, by its id, or a
 *  registered connection kind, for a new connection. Null when neither. */
function resolveTarget(registry: ConnectionRegistry, id: string): SetupTarget | null {
  const conn = registry.all().find((c) => c.id === id);
  if (conn) return { connectionKind: conn.connectionKind, connectionId: conn.id };
  return registry.isRegistered(id) ? { connectionKind: id } : null;
}
