// LINE: a LINE Official Account the guardian brings. Nothing in Connections
// imports it, so leaving it out of the wiring leaves every other kind working.
// Vocabulary: docs/design/connections.md.

import type { KindMount } from "../../kind-mount.js";
import { createLineDescriptor, type LineDescriptorDeps, lineMessaging } from "./descriptor.js";

export type { LineDescriptorDeps } from "./descriptor.js";
export { LINE_KIND } from "./webhook.js";

export function line(deps: LineDescriptorDeps): KindMount {
  return { descriptor: createLineDescriptor(deps), messaging: lineMessaging(deps) };
}
