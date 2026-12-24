// What Messaging (messaging/) may know of how Rome holds its accounts. This file
// alone reads the registry and the kinds for it, as held-connections.ts does for
// the connection layer.

import type { Account, ChatId, MessageReceipt, OutgoingMessage } from "@rome-os/app-runtime";
import { Effect } from "effect";
import type { MessagingFeature, MessagingFeatures } from "./messaging/adapter.js";
import { createMessaging, type HeldAccounts, type Messaging } from "./messaging/messaging.js";
import { platformOf } from "./platform.js";
import type { ConnectionRegistry } from "./registry.js";
import type { Connection } from "./types.js";

type Named = Pick<Connection, "id" | "connectionKind">;

/** Messaging over the registry's connections, and which account each one is. */
export interface ConnectionMessaging extends Messaging {
  /** The account messages reach through `connection`. One whose grant named no
   *  account answers to the connection's id. */
  accountOf(connection: Named): Account;
  /** The connection that reaches `account`, or null when none does. */
  connectionOf(account: Account): Connection | null;
}

/** `recorded` is the account a connection's grant named, or null. */
export function connectionMessaging(
  registry: Pick<ConnectionRegistry, "all" | "getDescriptor" | "receiveAll">,
  recorded: (connectionId: string) => Account | null,
): ConnectionMessaging {
  const accountOf = ({ id, connectionKind }: Named): Account =>
    recorded(id) ?? { platform: platformOf(connectionKind), id };
  const connectionOf = (account: Account): Connection | null =>
    registry.all().find((connection) => {
      const held = accountOf(connection);
      return held.platform === account.platform && held.id === account.id;
    }) ?? null;
  const held: HeldAccounts = {
    find(account) {
      const connection = connectionOf(account);
      const adapter =
        connection && registry.getDescriptor(connection.connectionKind)?.capabilities.messaging;
      if (!connection || !adapter) return null;
      return {
        features: adapter.features,
        use: (call) => connection.useMessagingClient(call),
      };
    },
    receive: (hear) =>
      registry.receiveAll((connection, message) =>
        Effect.suspend(() => hear(message, accountOf(connection))),
      ),
  };
  return { ...createMessaging(held), accountOf, connectionOf };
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
