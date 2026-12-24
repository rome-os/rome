// How a connection stands and the one step that fixes it: working, needs
// setup, or broken (docs/design/connections.md#concepts). Whoever shows a
// connection shows this answer and works out no state of its own.

import type { ConnectionStatus, NeededSetting } from "@rome/api-types/connection-kinds";
import type { ConnectionState } from "./types.js";

export type {
  BrokenReason,
  ConnectionStatus,
  NeededSetting,
} from "@rome/api-types/connection-kinds";

/** The facts a connection's status is read from. */
export interface StatusFacts {
  /** Whether the platform accepts the grant; null when the connection has no
   *  access, as before its first connect. */
  grant: ConnectionState | null;
  /** The access works, but its channel never learned which account it is. */
  accountUnknown: boolean;
  /** The access works, but lacks a permission that some of the kind's tools need. */
  permissionMissing: boolean;
  /** The settings the connection's kind read from the platform as missing. */
  settings: NeededSetting[];
}

/** The connection's status, or null while it has no access to stand on. A
 *  setting is read through the grant, so needs setup comes only once nothing
 *  calls for a reconnect. */
export function connectionStatus(facts: StatusFacts): ConnectionStatus | null {
  if (facts.grant === null) return null;
  if (facts.grant === "broken") return { state: "broken", reason: "access-refused" };
  if (facts.accountUnknown) return { state: "broken", reason: "account-unknown" };
  if (facts.permissionMissing) return { state: "broken", reason: "permission-missing" };
  if (facts.settings.length > 0) return { state: "needs-setup", settings: facts.settings };
  return { state: "working" };
}
