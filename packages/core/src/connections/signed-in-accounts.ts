// What the connector layer (connectors/) may know of a connection. This file
// alone reads connections and their kinds for it, so nothing else of either
// reaches a connector.

import type { DrizzleTx } from "../db/index.js";
import { createLogger } from "../logger.js";
import { accountOf } from "./connection.js";
import type { SignedInAccount, SignedInAccounts } from "./connectors/connectors.js";
import type { ConnectorNames } from "./connectors/names.js";
import { domainOf, platformOf } from "./platform.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Connection, ConnectionDescriptor, ProfileRecord } from "./types.js";

const log = createLogger("connectors");

/** What the service and the account of a connection are called. */
function identityOf(
  descriptor: ConnectionDescriptor,
  profile: ProfileRecord,
): Pick<SignedInAccount, "service" | "account" | "platform" | "accountId"> {
  const service = descriptor.label ?? descriptor.connectionKind;
  let account = service;
  try {
    const shown = descriptor.reviveProfile?.(profile);
    account =
      shown?.[descriptor.mentionedBy ?? "handle"] ??
      shown?.handle ??
      shown?.email ??
      shown?.displayName ??
      service;
  } catch (error) {
    // One account's record must not cost the others their tools.
    log.warn("an account's profile does not read", { kind: descriptor.connectionKind, error });
  }
  const reached = accountOf(descriptor, profile);
  return {
    service,
    account,
    platform: reached?.platform ?? platformOf(descriptor.connectionKind, domainOf(profile)),
    accountId: reached?.accountId ?? null,
  };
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
        const { profile } = connection.account;
        return [
          {
            connectionId: connection.id,
            kind: connection.connectionKind,
            ...identityOf(descriptor, profile),
            scopes: Array.isArray(profile.scopes) ? profile.scopes : [],
            tools: descriptor.service.tools(connection.account),
            callTool: connection.act?.callTool,
          },
        ];
      }),
    kindOn(platform) {
      const kind = registry
        .registeredKinds()
        .find((each) => platformOf(each) === platform && registry.getDescriptor(each)?.service);
      return kind ? { kind, label: registry.getDescriptor(kind)?.label ?? platform } : undefined;
    },
    renamed(actionName, args) {
      for (const kind of registry.registeredKinds()) {
        const old = registry.getDescriptor(kind)?.oldCalls;
        if (old && Object.hasOwn(old, actionName))
          return { service: platformOf(kind), ...old[actionName](args) };
      }
      return undefined;
    },
  };
}

/** Gives a connection whose kind has a service the prefix of its account, in the
 *  transaction that saves the connection. */
export function nameConnector(
  names: Pick<ConnectorNames, "claim">,
  registry: Pick<ConnectionRegistry, "getDescriptor">,
  tx: DrizzleTx,
  { id, connectionKind }: Pick<Connection, "id" | "connectionKind">,
  profile: ProfileRecord = {},
): void {
  const descriptor = registry.getDescriptor(connectionKind);
  if (!descriptor?.service) return;
  names.claim(tx, id, identityOf(descriptor, profile));
}
