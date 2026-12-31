// What the connection layer (connection-layer/) may know of how a connection is
// kept. This file alone reads the registry and the kinds for it, so nothing else
// of either reaches that layer.

import { hostOfAddedServiceId } from "./added-service-id.js";
import type { HeldConnections } from "./connection-layer/connections.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Connection, ConnectionDescriptor } from "./types.js";

const labelOf = (descriptor: ConnectionDescriptor) => descriptor.label ?? descriptor.connectionKind;

/** Whether the sign-in left out a permission that a tool of the kind needs, so
 *  that its calls are refused until the person signs in again and allows it. */
export const lacksPermission = (
  { adapter }: ConnectionDescriptor,
  { id, scopes = [] }: Pick<Connection, "id" | "scopes">,
): boolean =>
  adapter?.tools(id).some(({ rome }) => rome?.permission?.granted(scopes) === false) ?? false;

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
        return [
          {
            connectionId: connection.id,
            kind: connection.connectionKind,
            service: descriptor.serviceId,
            label: labelOf(descriptor),
            account: connection.account?.name ?? labelOf(descriptor),
            scopes: connection.scopes ?? [],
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
