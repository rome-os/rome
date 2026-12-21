// Every source the Connections routes list and hand ids to: Rome's own
// connections first, then the others wired in, such as Composio's.

import type { ApiDeps } from "../deps.js";
import { type RomeSource, romeSource } from "./rome-connections.js";
import type { ConnectionSource } from "../connection-source.js";

export function connectionSourcesOf(deps: ApiDeps): readonly [RomeSource, ...ConnectionSource[]] {
  return [romeSource(deps), ...(deps.connectionSources ?? [])];
}
