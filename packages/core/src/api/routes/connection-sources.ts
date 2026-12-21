// Every source the Connections routes list and hand ids to: Rome's own
// connections first, then the others wired in, such as Composio's.

import type { ApiDeps } from "../deps.js";
import { type RomeSource, romeSource } from "./rome-connections.js";
import type { ConnectionSource, Refused } from "../connection-source.js";

export function connectionSourcesOf(deps: ApiDeps): readonly [RomeSource, ...ConnectionSource[]] {
  return [romeSource(deps), ...(deps.connectionSources ?? [])];
}

/** The HTTP status a refusal answers with. */
export const STATUS_OF_REFUSAL = {
  unknown: 404,
  invalid: 400,
  conflict: 409,
  failed: 502,
} as const satisfies Record<Refused["reason"], number>;
