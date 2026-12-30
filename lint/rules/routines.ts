// Import rule for Routines, packages/core/src/routines/. A routine that a service's
// event fires listens to the event's source, and does not know who has the service
// send it. Design: rome-os/rome#4358.

import type { ImportRule } from "../import-rules.js";

const ROUTINES = "routines/";

export const routineRules: ImportRule[] = [
  {
    name: "routines-below-connections",
    description: `A file in ${ROUTINES} imports nothing of connections/, type-only imports included. It gets a service's events through ServiceEvents (routines/event-source.ts), which index.ts hands in. Tests may import more.`,
    rejects: (imp) =>
      imp.kind === "file" &&
      imp.from.startsWith(ROUTINES) &&
      !/\.test\.tsx?$/.test(imp.from) &&
      imp.to.startsWith("connections/"),
  },
];
