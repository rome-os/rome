// `GET /api/connections` by kind. The rules live in
// `@rome/api-types/connection-kind-entries`, which the dashboard's mock mode
// imports too; this file feeds them Rome's Composio services.

import {
  composioKindEntries as composioEntriesOf,
  kindEntries,
} from "@rome/api-types/connection-kind-entries";
import type { KindEntry } from "@rome/api-types/connection-kinds";
import { COMPOSIO_SERVICES, type ComposioAccounts } from "../../connections/composio/index.js";

export { kindEntries };

/** One entry per service Rome offers through Composio, each with Rome's one
 *  account there. */
export function composioKindEntries(composio: ComposioAccounts): KindEntry[] {
  return composioEntriesOf(COMPOSIO_SERVICES, composio);
}
