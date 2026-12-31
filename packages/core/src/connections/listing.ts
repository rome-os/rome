// What the lists of services ask of each service: the Connections list
// (`GET /connections`) and the `<connections>` header agents read. A service
// answers it in its own folder and it is registered beside the service.
// Connections keeps it and decides nothing by it.

import type { FinishesOn } from "@rome/api-types/connection-kinds";

/** Vocabulary: docs/design/connections.md. */
export interface Listing {
  /** One sentence or two in English for agents, connected or not: what Rome can
   *  do with the service and what it cannot. The words people read are the
   *  kind's about. */
  readonly agentSummary?: string;
  /** Where connecting is finished when not every client can: `"web"` when only
   *  the dashboard finishes it, `"computer"` when the dashboard must be on a
   *  device apart from the phone. The iOS app then neither starts a setup it
   *  cannot finish nor disconnects what it cannot connect. */
  readonly finishesOn?: FinishesOn;
  /** Rome Cloud connects the service, so a Rome not linked to it cannot, and the
   *  list says why. The setup fails with the same reason (`throughRomeCloud`). */
  readonly needsRomeCloud?: true;
}
