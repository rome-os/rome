// The events that can be waited for, read at each search from what the services declare.
// Nothing is stored, so no event that arrives changes the answer. A connection changes only
// the accounts it lists.

import type { CatalogEvent } from "@rome-os/app-runtime";
import { searchCatalog } from "../agent/index.js";

/** The catalog as an action reads it, in the main process or from a worker. */
export interface EventCatalog {
  search(query: string, limit?: number): Promise<CatalogEvent[]>;
}

/** An event as the connection layer lists it. */
type DeclaredEvent = Omit<CatalogEvent, "accounts"> & { accounts: readonly string[] };

/** Declared to subscribe to all of a service's events at once. It is no event itself. */
const EVERY_EVENT = "*";

/** The declared events that match a regular expression, by the rules of `search_actions`. */
export function searchEventCatalog(
  declared: readonly DeclaredEvent[],
  queryText: string,
  limit?: number,
): CatalogEvent[] {
  return searchCatalog(
    // By service, so that equals of one name do not come in the order of registration.
    declared
      .filter(({ name }) => name !== EVERY_EVENT)
      .sort((left, right) => left.service.localeCompare(right.service)),
    queryText,
    limit,
    // A service in the ranked name would score all of its events alike. Each part is a
    // text of its own too, for a query with ^ or $.
    ({ service, name, description }) => ({
      name,
      description,
      texts: [
        service,
        name,
        description,
        `${service}.${name}`,
        `${service}.${name} ${description}`,
      ],
    }),
  ).map(({ service, name, description, inputSchema, accounts }) => ({
    service,
    name,
    description,
    inputSchema,
    accounts: [...accounts],
  }));
}
