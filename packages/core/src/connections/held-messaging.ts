// What Messaging (messaging/) may know of how Rome holds its accounts. This file
// alone reads the registry and the kinds for it, as held-connections.ts does for
// the connection layer.

import type { AccountLink } from "@rome/api-types/account-agents";
import type { Account, ChatId, MessageReceipt, OutgoingMessage } from "@rome-os/app-runtime";
import { Effect } from "effect";
import type { MessagingFeature, MessagingFeatures } from "./messaging/adapter.js";
import {
  createMessaging,
  type HeldAccount,
  type HeldAccounts,
  type Messaging,
} from "./messaging/messaging.js";
import type { UnheardSpaces } from "./messaging/unheard-spaces.js";
import { platformOf } from "./platform.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Connection, ConnectionDescriptor } from "./types.js";

type Named = Pick<Connection, "id" | "connectionKind">;

/** Messaging over the registry's connections, and which account each one is. */
export interface ConnectionMessaging extends Messaging {
  /** The account messages reach through `connection`. One whose grant named no
   *  account answers to the connection's id. */
  accountOf(connection: Named): Account;
  /** The connection that reaches `account`, or null when none does. */
  connectionOf(account: Account): Connection | null;
}

/** What Settings shows the account as, or null for a profile that does not read. */
function shownName(descriptor: ConnectionDescriptor, { profile }: Connection): string | null {
  try {
    const shown = descriptor.reviveProfile?.(profile);
    return shown?.displayName ?? shown?.handle ?? null;
  } catch {
    return null;
  }
}

/** `recorded` is the account a connection's grant named, or null. `linkOf` is the
 *  kind of link an agent has to the accounts of a kind, or null. Only an own
 *  account has spaces. */
export function connectionMessaging(
  registry: Pick<ConnectionRegistry, "all" | "getDescriptor" | "receiveAll">,
  recorded: (connectionId: string) => Account | null,
  unheard: UnheardSpaces,
  linkOf: (connectionKind: string) => AccountLink | null,
): ConnectionMessaging {
  const accountOf = ({ id, connectionKind }: Named): Account =>
    recorded(id) ?? { platform: platformOf(connectionKind), id };
  const connectionOf = (account: Account): Connection | null =>
    registry.all().find((connection) => {
      const held = accountOf(connection);
      return held.platform === account.platform && held.id === account.id;
    }) ?? null;
  const heldBy = (connection: Connection): HeldAccount | null => {
    const adapter = registry.getDescriptor(connection.connectionKind)?.capabilities.messaging;
    return adapter
      ? { features: adapter.features, use: (call) => connection.useMessagingClient(call) }
      : null;
  };
  const held: HeldAccounts = {
    find(account) {
      const connection = connectionOf(account);
      return connection && heldBy(connection);
    },
    own: () =>
      registry.all().flatMap((connection) => {
        const descriptor = registry.getDescriptor(connection.connectionKind);
        const account = heldBy(connection);
        if (!descriptor || !account || linkOf(connection.connectionKind) !== "own_account")
          return [];
        if (connection.state() === null) return [];
        const name = shownName(descriptor, connection);
        return [{ ...account, account: accountOf(connection), name }];
      }),
    receive: (hear) =>
      registry.receiveAll((connection, message) =>
        Effect.suspend(() => hear(message, accountOf(connection))),
      ),
  };
  return { ...createMessaging(held, unheard), accountOf, connectionOf };
}

/** Sends as the account of `connection`. */
export function sendOn(
  messaging: Pick<ConnectionMessaging, "send" | "accountOf">,
  connection: Named,
  chatId: ChatId,
  message: OutgoingMessage,
): Effect.Effect<MessageReceipt, Error> {
  return messaging.send(messaging.accountOf(connection), chatId, message);
}

/** `feature` of `connection`'s account, or null when its app has none or the
 *  connection does not work now. For a caller that leaves the feature out while
 *  the account is down rather than failing. */
export function workingFeature<F extends MessagingFeature>(
  messaging: Pick<ConnectionMessaging, "feature" | "accountOf">,
  connection: Named & Pick<Connection, "isUnlocked">,
  feature: F,
): MessagingFeatures[F] | null {
  return connection.isUnlocked("chat")
    ? messaging.feature(messaging.accountOf(connection), feature)
    : null;
}
