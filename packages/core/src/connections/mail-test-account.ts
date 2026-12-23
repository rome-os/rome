// One connected mail account for tests: the ledger, the registry and the
// service's own code run for real, and only the service's API is a fake.

import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { createTestDb } from "../test/db.js";
import { withForwardedApprovalId } from "./approved-send.js";
import { ConnectorActions } from "./connector-actions.js";
import { type ConnectorsDeps, RomeConnectors } from "./connectors/connectors.js";
import { oauthDescriptor } from "./oauth/test-descriptor.js";
import { ConnectionRegistry } from "./registry.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { signedInAccounts } from "./signed-in-accounts.js";

export async function mailAccount(
  kind: "google" | "microsoft",
  scopes: string[],
  claimApproval: ConnectorsDeps["claimApproval"] = async () => true,
) {
  const test = createTestDb();
  const registry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(test.db),
  });
  registry.register(oauthDescriptor(kind));
  const connection = await registry.giveGrant(
    kind,
    undefined,
    "user",
    { material: { accessToken: "test-token" }, expiresAt: "never" },
    { subject: "me", email: "guardian@example.com", scopes },
  );
  const accounts = signedInAccounts(registry);
  const connectors = new RomeConnectors({ accounts, claimApproval, offersCard: () => true });
  const connectorActions = new ConnectorActions(connectors);
  const actions = new ActionRegistryImpl();
  actions.provide(connectorActions);
  const [{ service }] = connectors.list();
  const action = (tool: string) => actions.get(`${service}:${tool}`)!;
  return {
    registry,
    accounts,
    connection,
    connectors,
    connectorActions,
    actions,
    action,
    call: (tool: string, args: Record<string, unknown>) => action(tool).execute(args, {} as never),
    /** Calls a tool as the guardian's approval of it does. */
    approved: (tool: string, args: Record<string, unknown>) =>
      withForwardedApprovalId("approved", () => action(tool).execute(args, {} as never)),
    close: test.close,
  };
}
