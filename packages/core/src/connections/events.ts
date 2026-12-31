// Connection domain events. Vocabulary: docs/design/connections.md.

import type { DrizzleTx } from "../db/index.js";
import type { ConnectOrigin } from "./connect-origins.js";
import type { GrantAccount } from "./grant.js";
import type { ConnectionRecord } from "./repository.js";
import type { Account, ConnectionId, ProfileRecord } from "./types.js";

/** The connection an event is about, by identity and kind. */
export interface ConnectionRef {
  id: ConnectionId;
  connectionKind: string;
}

/** What happened to a connection, raised inside the transaction that saved
 *  it, so whatever another context records for it commits or rolls back with
 *  the connection.
 *
 *  - `connected`: the connection was saved for the first time. `profile`,
 *    `account` and `reaches` are the grant's, and absent when it was minted holding no grant;
 *    `granted` says it holds one. `origin` is where the connect started,
 *    when the grant came from a setup.
 *  - `fixed`: a grant replaced the grant of a connection that already
 *    existed. `profile`, `account`, `reaches` and `origin` as for `connected`.
 *  - `broken`: the platform stopped accepting the grant. The connection keeps
 *    its account, and Rome neither hears nor speaks through it until a fix.
 *  - `revoked`: the connection's grant was revoked, so it reaches no account
 *    until a grant fills it again.
 *  - `disconnected`: the connection and its grant were removed. */
export type ConnectionEvent =
  | {
      kind: "connected";
      connection: ConnectionRecord;
      profile?: ProfileRecord;
      account?: Account;
      reaches?: GrantAccount;
      granted?: true;
      origin?: ConnectOrigin;
    }
  | {
      kind: "fixed";
      connection: ConnectionRef;
      profile?: ProfileRecord;
      account?: Account;
      reaches?: GrantAccount;
      origin?: ConnectOrigin;
    }
  | { kind: "broken"; connection: ConnectionRef; reason: string }
  | { kind: "disconnected"; connection: ConnectionRef };

/** A subscriber to connection events. It runs synchronously inside the
 *  transaction, and a throw rolls the connection's write back. */
export type ConnectionEventHandler = (tx: DrizzleTx, event: ConnectionEvent) => void;
