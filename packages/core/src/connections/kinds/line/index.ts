// LINE: a LINE Official Account the guardian brings. Nothing in Connections
// imports it, so leaving it out of the wiring leaves every other kind working.
// Vocabulary: docs/design/connections.md.

import type { KindMount } from "../../kind-mount.js";
import { createLineDescriptor, type LineDescriptorDeps } from "./descriptor.js";

export { deliverLineFrame, isLineFrame } from "./drain.js";
export type { LineDescriptorDeps } from "./descriptor.js";
export { LINE_KIND } from "./descriptor.js";

export function line(deps: LineDescriptorDeps): KindMount {
  return { descriptor: createLineDescriptor(deps) };
}
