// What the connection layer (connection-layer/) may know of how a connection is
// kept. This file alone reads the registry and the kinds for it, so nothing else
// of either reaches that layer.

import { hostOfAddedServiceId } from "./added-service-id.js";
import type { HeldConnections } from "./connection-layer/connections.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Connection } from "./types.js";

/** Whether the sign-in left out a permission that a tool of the kind needs, so
 *  that its calls are refused until the person signs in again and allows it. */
export const lacksPermission = ({
  tools,
  scopes = [],
}: Pick<Connection, "tools" | "scopes">): boolean =>
  tools.some(({ rome }) => rome?.permission?.granted(scopes) === false);

/** The connections of `registry` that reach a service with tools, read each time. */
export function heldConnections(
  registry: Pick<
    ConnectionRegistry,
    "all" | "wholeConnection" | "wholeService" | "isAdded" | "receiveEvents" | "registeredKinds"
  >,
): HeldConnections {
  return {
    addedAt: hostOfAddedServiceId,
    all: () =>
      registry.all().flatMap((connection) => {
        const service = registry.wholeService(connection.connectionKind);
        if (!service?.open || connection.state() === null) return [];
        const { act } = registry.wholeConnection(connection.id);
        return [
          {
            connectionId: connection.id,
            kind: connection.connectionKind,
            service: service.id,
            label: service.name,
            account: connection.account?.name ?? service.name,
            scopes: connection.scopes ?? [],
            tools: connection.tools,
            callTool: act?.callTool,
            followEvents: act?.followEvents,
            receiveEvents: (ask) => registry.receiveEvents(connection.id, ask),
          },
        ];
      }),
    services: () =>
      registry.registeredKinds().flatMap((kind) => {
        const service = registry.wholeService(kind);
        if (!service?.open) return [];
        // One being connected for the first time is no service of Rome's yet.
        if (registry.isAdded(kind) && !registry.all().some((each) => each.connectionKind === kind))
          return [];
        return [
          {
            id: service.id,
            label: service.name,
            kind,
            events: service.events ?? [],
          },
        ];
      }),
  };
}
