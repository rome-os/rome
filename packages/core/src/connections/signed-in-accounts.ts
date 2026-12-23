// What the connector layer (connectors/) may know of a connection. This file
// alone reads connections and their kinds for it, so nothing else of either
// reaches a connector.

import { createLogger } from "../logger.js";
import { hostOfAddedServiceId } from "./added-service-id.js";
import type { SignedInAccounts } from "./connectors/connectors.js";
import type { ConnectionRegistry } from "./registry.js";
import type { ConnectionDescriptor, ProfileRecord } from "./types.js";

const log = createLogger("connectors");

const labelOf = (descriptor: ConnectionDescriptor) => descriptor.label ?? descriptor.connectionKind;

/** The account as a person reads it, or its service where it has no name. */
function accountOf(descriptor: ConnectionDescriptor, profile: ProfileRecord): string {
  try {
    const text = descriptor.accountText?.(profile);
    if (text) return text;
    const shown = descriptor.reviveProfile?.(profile);
    const name =
      shown?.[descriptor.mentionedBy ?? "handle"] ??
      shown?.handle ??
      shown?.email ??
      shown?.displayName;
    if (name) return name;
  } catch (error) {
    // One account's record must not cost the others their tools.
    log.warn("an account's profile does not read", { kind: descriptor.connectionKind, error });
  }
  return labelOf(descriptor);
}

/** The accounts of `registry` whose kinds have a service, read each time. */
export function signedInAccounts(
  registry: Pick<ConnectionRegistry, "all" | "getDescriptor" | "registeredKinds">,
): SignedInAccounts {
  return {
    addedAt: hostOfAddedServiceId,
    all: () =>
      registry.all().flatMap((connection) => {
        const descriptor = registry.getDescriptor(connection.connectionKind);
        if (!descriptor?.service || connection.state() === null) return [];
        const { profile } = connection;
        return [
          {
            connectionId: connection.id,
            kind: connection.connectionKind,
            service: descriptor.serviceId,
            label: labelOf(descriptor),
            account: accountOf(descriptor, profile),
            scopes: Array.isArray(profile.scopes) ? profile.scopes : [],
            tools: descriptor.service.tools(),
            callTool: connection.act?.callTool,
          },
        ];
      }),
    services: () =>
      registry.registeredKinds().flatMap((kind) => {
        const descriptor = registry.getDescriptor(kind);
        if (!descriptor?.service) return [];
        // One being connected for the first time is no service of Rome's yet.
        if (descriptor.added && !registry.all().some((each) => each.connectionKind === kind))
          return [];
        return [{ id: descriptor.serviceId, label: labelOf(descriptor), kind }];
      }),
  };
}
