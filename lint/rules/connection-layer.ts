// Import rules for the connection layer, packages/core/src/connections/connection-layer/.
// It gives every connected account tools of its own, whatever its service, so
// it knows a service only by the interface in connections/service-adapter.ts.
// Connections and their kinds reach it as `HeldConnections`, a type of its own
// that connections/held-connections.ts fills in.

import type { ImportRule } from "../import-rules.js";

const CONNECTION_LAYER = "connections/connection-layer/";

/** What the connection layer may import of the rest of Connections. */
const ALLOWED: ReadonlySet<string> = new Set([
  "connections/service-adapter.ts",
  "connections/errors.ts",
  "connections/connection-required.ts",
]);

export const connectionLayerRules: ImportRule[] = [
  {
    name: "connection-layer-knows-services-by-interface",
    description: `The connection layer treats every service alike, so a file in ${CONNECTION_LAYER} imports nothing of the rest of connections/ but ${[...ALLOWED].join(", ")}, type-only imports included. No service, no connection kind and no registry. What it needs of a connection goes into HeldConnections, which connections/held-connections.ts fills in. Tests may import more.`,
    rejects: (imp) =>
      imp.kind === "file" &&
      imp.from.startsWith(CONNECTION_LAYER) &&
      !/\.test\.tsx?$/.test(imp.from) &&
      imp.to.startsWith("connections/") &&
      !imp.to.startsWith(CONNECTION_LAYER) &&
      !ALLOWED.has(imp.to),
  },
];
