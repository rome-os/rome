// LINE: a LINE Official Account the guardian brings. Nothing in Connections
// imports it, so leaving it out of the wiring leaves every other kind working.
// Vocabulary: docs/design/connections.md.

import type { KindMount } from "../../kind-mount.js";
import { lineService, type LineDeps, lineMessaging } from "./service.js";

export type { LineDeps } from "./service.js";
export { LINE_KIND } from "./webhook.js";

export function line(deps: LineDeps): KindMount {
  return { service: lineService(deps), messaging: lineMessaging(deps) };
}
