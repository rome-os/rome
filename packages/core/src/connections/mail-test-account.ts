// One connected mail account for tests: the ledger, the registry and the
// service's own code run for real, and only the service's API is a fake.

import { NO_EVENTS } from "../test/no-events.js";
import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { createTestDb } from "../test/db.js";
import { withForwardedApprovalId } from "./approved-send.js";
import { ConnectionActions } from "./connection-actions.js";
import { type ConnectionsDeps, RomeConnections } from "./connection-layer/connections.js";
import { oauthKindOf } from "./oauth/descriptor.js";
import { oauthDescriptor } from "./oauth/test-descriptor.js";
import { ConnectionRegistry } from "./registry.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { heldConnections } from "./held-connections.js";

export async function mailAccount(
  kind: "google" | "microsoft",
  scopes: string[],
  claimApproval: ConnectionsDeps["claimApproval"] = async () => true,
) {
  const test = createTestDb();
  const registry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(test.db),
  });
  registry.register(oauthDescriptor(kind), {
    savedAs: kind,
    mailReader: oauthKindOf(kind).mailReader,
  });
  const connection = await registry.giveGrant(kind, undefined, {
    credential: { material: { accessToken: "test-token" }, expiresAt: "never", scopes },
    account: { id: "me", name: "guardian@example.com", email: "guardian@example.com" },
  });
  const accounts = heldConnections(registry);
  const connections = new RomeConnections({
    events: NO_EVENTS,
    held: accounts,
    claimApproval,
    offersCard: () => true,
  });
  const connectionActions = new ConnectionActions(connections);
  const actions = new ActionRegistryImpl();
  actions.provide(connectionActions);
  const [{ service }] = connections.list();
  const action = (tool: string) => actions.get(`${service}:${tool}`)!;
  return {
    registry,
    accounts,
    connection,
    connections,
    connectionActions,
    actions,
    action,
    call: (tool: string, args: Record<string, unknown>) => action(tool).execute(args, {} as never),
    /** Calls a tool as the guardian's approval of it does. */
    approved: (tool: string, args: Record<string, unknown>) =>
      withForwardedApprovalId("approved", () => action(tool).execute(args, {} as never)),
    close: test.close,
  };
}
