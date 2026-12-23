// What the connector layer (connectors/) may know of a connection. This file
// alone reads connections and their kinds for it, so nothing else of either
// reaches a connector.

import { createLogger } from "../logger.js";
import type { SignedInAccounts } from "./connectors/connectors.js";
import type { ConnectionRegistry } from "./registry.js";
import type { ConnectionDescriptor, ProfileRecord } from "./types.js";

const log = createLogger("connectors");

const labelOf = (descriptor: ConnectionDescriptor) => descriptor.label ?? descriptor.connectionKind;

/** A service's id from its label, in an app id's grammar, which action names
 *  already follow. What a label says in brackets is how it is connected:
 *  "GitHub (by repository)". */
const idOf = (label: string): string =>
  label
    .replace(/\s*\(.*\)$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+|-+$/g, "");

/** The id of the service that connections of a kind reach. */
export const serviceIdOf = (descriptor: ConnectionDescriptor): string => idOf(labelOf(descriptor));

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
    all: () =>
      registry.all().flatMap((connection) => {
        const descriptor = registry.getDescriptor(connection.connectionKind);
        if (!descriptor?.service || connection.state() === null) return [];
        const { profile } = connection;
        const label = labelOf(descriptor);
        return [
          {
            connectionId: connection.id,
            kind: connection.connectionKind,
            service: idOf(label),
            label,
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
        const label = labelOf(descriptor);
        return [{ id: idOf(label), label, kind }];
      }),
  };
}
