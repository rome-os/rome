// Starting a connection's setup for one grant, as the Connections page's
// Connect does (`POST /api/connections/:id/grants/:name/setup`) and as core's
// connect card does in the chat. Vocabulary: docs/design/connections.md.

import { ADDED_SERVICE_GRANT, type AddedServices, alreadyConnectedAs } from "../added-services.js";
import { accessOf } from "../access.js";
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

/** What a start works with. */
export interface SetupStartDeps {
  registry: ConnectionRegistry;
  manager: SetupManager;
  /** Whether Rome offers a kind of connection here. A start named by a kind
   *  it does not offer is refused; a reconnect by connection id is not. */
  offered: (connectionKind: string) => Promise<boolean>;
  /** Judges the address and the name a start gives a service. */
  addedServices?: Pick<AddedServices, "prepare" | "newAddress"> | undefined;
  /** Whether Rome offers to add a service by its address here. */
  addByUrlOffered?: () => Promise<boolean>;
}

/** Who starts a setup, and from where. */
export interface SetupStarter {
  /** The Rome Cloud account of the person who pressed Connect. */
  startedBy?: string;
  /** The dashboard origin Connect was pressed on, where the OAuth callback
   *  sends the guardian back when it lands on another origin. */
  returnOrigin?: string;
  /** The person who pressed Connect, as an owner key, when known. */
  owner?: string | null;
  /** The chat Connect was pressed in, when it was pressed in one. */
  fromChat?: string;
}

const refused = (code: 400 | 404 | 409, error: string): SetupStartOutcome => ({
  status: "refused",
  code,
  error,
});

type JudgedAddress = ReturnType<AddedServices["prepare" | "newAddress"]>;

const refusedAddress = (why: Exclude<JudgedAddress, { status: "ready" }>): SetupStartOutcome =>
  why.status === "already_added"
    ? refused(409, alreadyConnectedAs(why.name))
    : refused(400, why.message);

/** Starts connecting the service at `address` as `name`, which becomes a kind of its own.
 *  No outcome says the address, as it may hold a key. */
export async function startAddedServiceSetup(
  deps: SetupStartDeps,
  { address, name, ...starter }: SetupStarter & { address: string; name: string },
): Promise<SetupStartOutcome> {
  if (!deps.addedServices || !(await deps.addByUrlOffered?.()))
    return refused(404, "Unknown connection.");
  const prepared = deps.addedServices.prepare(address, name);
  if (prepared.status !== "ready") return refusedAddress(prepared);
  try {
    return await startConnectionSetup(deps, {
      ...starter,
      idOrKind: prepared.id,
      grant: ADDED_SERVICE_GRANT,
    });
  } finally {
    prepared.release();
  }
}

/**
 * Starts the setup for `grant` of what `idOrKind` addresses, or re-attaches to
 * the one running there. `idOrKind` is a connection id, to fix that
 * connection, or a connection kind, to connect a new one. `force` cancels a
 * live setup and starts a fresh one. A connection a failed removal left behind
 * is removed first and refused, so no setup connects into its old account.
 */
export async function startConnectionSetup(
  deps: SetupStartDeps,
  request: SetupStarter & {
    idOrKind: string;
    grant: string;
    force?: boolean;
    /** The new address of an added service, for a reconnect that changes it. */
    address?: string;
  },
): Promise<SetupStartOutcome> {
  const { registry, manager } = deps;
  const { idOrKind, grant, force = false, startedBy, returnOrigin } = request;
  const target = resolveTarget(registry, idOrKind);
  if (!target) return refused(404, "Unknown connection.");
  // Checked before anything below touches the account, so a start for a
  // grant with no setup changes nothing.
  const descriptor = registry.getDescriptor(target.connectionKind);
  if (!target.connectionId) {
    const offered = descriptor?.added
      ? await deps.addByUrlOffered?.()
      : await deps.offered(target.connectionKind);
    if (!offered) return refused(404, "This kind of connection is not offered yet.");
  }
  if (descriptor?.grant !== grant || !accessOf(descriptor).requestAccess) {
    return refused(404, "No setup for this grant.");
  }
  // A deprecated kind connects no new account. The grant write refuses one
  // too; this answers before the guardian gives anything.
  if (descriptor.deprecated && !target.connectionId) {
    return refused(
      409,
      `${descriptor.label ?? target.connectionKind} is deprecated, so Rome connects no new one.`,
    );
  }
  let address: string | undefined;
  if (request.address !== undefined) {
    if (!target.connectionId || !descriptor.added || !deps.addedServices) {
      return refused(400, "This connection has no address to change.");
    }
    const judged = deps.addedServices.newAddress(target.connectionKind, request.address);
    if (judged.status !== "ready") return refusedAddress(judged);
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
      return refused(404, "No setup for this grant.");
    }
    // An account that connects again starts fresh, so the card of a
    // disconnected account offers no setup into it. Its card goes on the next
    // refresh, and the connection kind's own Connect starts the new account.
    if (err instanceof SetupRefusedError) {
      return refused(409, err.message);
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
