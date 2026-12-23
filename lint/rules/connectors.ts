// Import rules for the connector layer, packages/core/src/connections/connectors/.
// It gives every connected account tools of its own, whatever its service, so
// it knows a service only by the interface in connections/service.ts.
// Connections and their kinds reach it as `SignedInAccounts`, a type of its own
// that connections/signed-in-accounts.ts fills in.

import type { ImportRule } from "../import-rules.js";

const CONNECTORS = "connections/connectors/";

/** What the connector layer may import of the rest of Connections. */
const ALLOWED: ReadonlySet<string> = new Set([
  "connections/service.ts",
  "connections/errors.ts",
  "connections/connection-required.ts",
  "connections/approved-send.ts",
]);

export const connectorRules: ImportRule[] = [
  {
    name: "connectors-know-services-by-interface",
    description: `The connector layer treats every service alike, so a file in ${CONNECTORS} imports nothing of the rest of connections/ but ${[...ALLOWED].join(", ")}, type-only imports included. No service, no connection kind and no registry. What it needs of a connection goes into SignedInAccounts, which connections/signed-in-accounts.ts fills in. Tests may import more.`,
    rejects: (imp) =>
      imp.kind === "file" &&
      imp.from.startsWith(CONNECTORS) &&
      !/\.test\.tsx?$/.test(imp.from) &&
      imp.to.startsWith("connections/") &&
      !imp.to.startsWith(CONNECTORS) &&
      !ALLOWED.has(imp.to),
  },
];
