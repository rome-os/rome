// How a connection stands and the one step that fixes it: working, needs
// setup, or broken (docs/design/connections.md#concepts). Whoever shows a
// connection shows this answer and works out no state of its own.

import type { ConnectionState } from "./types.js";

/** One setting on the platform that stops some or all of what a connection
 *  does, with where the guardian changes it. */
export interface NeededSetting {
  /** Which setting, as `<kind>.<setting>` such as `github-app.install`, so a
   *  client words it in its own language. */
  id: string;
  /** The values its wording names, such as the GitHub account's `login`. */
  params: Record<string, string>;
  /** The setting in English, for a client that knows no wording for `id`. */
  text: string;
  /** The platform's page where it is changed, or null when the platform
   *  names none. */
  url: string | null;
}

/** Why only reconnecting fixes a broken connection. */
export type BrokenReason =
  /** The platform stopped accepting the access. */
  | "access-refused"
  /** The access works, but Rome cannot tell which account it reaches. */
  | "account-unknown";

export type ConnectionStatus =
  | { state: "working" }
  | { state: "needs-setup"; settings: NeededSetting[] }
  | { state: "broken"; reason: BrokenReason };

/** The facts a connection's status is read from. */
export interface StatusFacts {
  /** Whether the platform accepts the grant; null when the connection has no
   *  access, as before its first connect. */
  grant: ConnectionState | null;
  /** The access works, but its channel never learned which account it is. */
  accountUnknown: boolean;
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
  if (facts.settings.length > 0) return { state: "needs-setup", settings: facts.settings };
  return { state: "working" };
}
