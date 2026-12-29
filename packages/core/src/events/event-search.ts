// The events that can be waited for, read at each search from what the services declare.
// Nothing is stored, so no event that arrives and no connection changes the answer.

import { searchCatalog } from "../agent/index.js";

export interface CatalogEvent {
  /** Who has it, such as `github`. */
  service: string;
  /** Its name in the service, such as `pull_request`. */
  name: string;
  /** When it happens and what its data holds. */
  description: string;
  /** Of the arguments that getting it takes, as JSON Schema. */
  inputSchema: Record<string, unknown>;
}

/** Declared to subscribe to all of a service's events at once. It is no event itself. */
const EVERY_EVENT = "*";

/** The declared events that match a regular expression, by the rules of `search_actions`. */
export function searchEventCatalog(
  declared: readonly CatalogEvent[],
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
    // A service in the ranked name would score all of its events alike. The names are texts
    // of their own too, for a query with ^ or $.
    ({ service, name, description }) => ({
      name,
      description,
      texts: [name, `${service}.${name}`, `${service}.${name} ${description}`],
    }),
  ).map(({ service, name, description, inputSchema }) => ({
    service,
    name,
    description,
    inputSchema,
  }));
}
