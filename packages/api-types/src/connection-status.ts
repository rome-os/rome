// How a connection stands and the one step that fixes it, as Connections
// answers it (docs/design/connections.md#concepts). Core computes it
// (`connections/status.ts`); every client shows it as given.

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
