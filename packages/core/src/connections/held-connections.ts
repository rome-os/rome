// What the connection layer (connection-layer/) may know of how a connection is
// kept. This file alone reads the registry and the kinds for it, so nothing else
// of either reaches that layer.

import { createLogger } from "../logger.js";
import { hostOfAddedServiceId } from "./added-service-id.js";
import type { HeldConnections } from "./connection-layer/connections.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Connection, ConnectionDescriptor, ProfileRecord } from "./types.js";

const log = createLogger("connections");

const labelOf = (descriptor: ConnectionDescriptor) => descriptor.label ?? descriptor.connectionKind;

/** The account as a person reads it and a call names it, or undefined where it has
 *  no name. */
export function accountNameOf(
  descriptor: ConnectionDescriptor,
  profile: ProfileRecord,
): string | undefined {
  try {
    const text = descriptor.accountText?.(profile);
    if (text) return text;
    const shown = descriptor.reviveProfile?.(profile);
    const name =
      shown?.[descriptor.mentionedBy ?? "handle"] ??
      shown?.handle ??
      shown?.email ??
      shown?.displayName;
    return name || undefined;
  } catch (error) {
    // One account's record must not cost the others their tools.
    log.warn("an account's profile does not read", { kind: descriptor.connectionKind, error });
    return undefined;
  }
}

const scopesOf = ({ scopes }: ProfileRecord): readonly unknown[] =>
  Array.isArray(scopes) ? scopes : [];

/** Whether the sign-in left out a permission that a tool of the kind needs, so
 *  that its calls are refused until the person signs in again and allows it. */
export const lacksPermission = (
  { adapter }: ConnectionDescriptor,
  { id, profile }: Pick<Connection, "id" | "profile">,
): boolean =>
  adapter?.tools(id).some(({ rome }) => rome?.permission?.granted(scopesOf(profile)) === false) ??
  false;

/** The connections of `registry` whose kinds have an adapter, read each time. */
export function heldConnections(
  registry: Pick<ConnectionRegistry, "all" | "getDescriptor" | "registeredKinds">,
): HeldConnections {
  return {
    addedAt: hostOfAddedServiceId,
    all: () =>
      registry.all().flatMap((connection) => {
        const descriptor = registry.getDescriptor(connection.connectionKind);
        if (!descriptor?.adapter || connection.state() === null) return [];
        const { profile } = connection;
        return [
          {
            connectionId: connection.id,
            kind: connection.connectionKind,
            service: descriptor.serviceId,
            label: labelOf(descriptor),
            account: accountNameOf(descriptor, profile) ?? labelOf(descriptor),
            scopes: scopesOf(profile),
            tools: descriptor.adapter.tools(connection.id),
            callTool: connection.act?.callTool,
            followEvents: connection.act?.followEvents,
            followWhileBroken: descriptor.adapter.followWhileBroken?.(connection.id),
          },
        ];
      }),
    services: () =>
      registry.registeredKinds().flatMap((kind) => {
        const descriptor = registry.getDescriptor(kind);
        if (!descriptor?.adapter) return [];
        // One being connected for the first time is no service of Rome's yet.
        if (descriptor.added && !registry.all().some((each) => each.connectionKind === kind))
          return [];
        return [
          {
            id: descriptor.serviceId,
            label: labelOf(descriptor),
            kind,
            events: descriptor.adapter.events(),
            isOf: descriptor.adapter.isOf,
          },
        ];
      }),
  };
}
