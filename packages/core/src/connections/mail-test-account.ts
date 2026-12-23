// One connected mail account for tests: the ledger, the registry and the
// service's own code run for real, and only the service's API is a fake.

import { ActionRegistryImpl } from "../apps/actions/registry.js";
import { createTestDb } from "../test/db.js";
import { withForwardedApprovalId } from "./approved-send.js";
import { Connectors, type ConnectorsDeps } from "./connectors/old-connectors.js";
import { ConnectorNames } from "./connectors/names.js";
import { oauthDescriptor } from "./oauth/test-descriptor.js";
import { ConnectionRegistry } from "./registry.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { nameConnector, signedInAccounts } from "./old-signed-in-accounts.js";

export async function mailAccount(
  kind: "google" | "microsoft",
  scopes: string[],
  claimApproval: ConnectorsDeps["claimApproval"] = async () => true,
) {
  const test = createTestDb();
  const names = new ConnectorNames(test.db);
  const registry: ConnectionRegistry = new ConnectionRegistry({
    repository: new DrizzleConnectionsRepository(test.db),
    onEvent: (tx, event) => {
      if (event.kind === "connected")
        nameConnector(names, registry, tx, event.connection, event.profile);
    },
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
  const connectors = new Connectors({
    accounts,
    names,
    claimApproval,
    offersCard: () => true,
  });
  const actions = new ActionRegistryImpl();
  actions.provide(connectors);
  const { prefix } = connectors.of(connection.id)!;
  const action = (tool: string) => actions.get(`${prefix}:${tool}`)!;
  return {
    registry,
    accounts,
    connection,
    connectors,
    actions,
    action,
    call: (tool: string, args: Record<string, unknown>) => action(tool).execute(args, {} as never),
    /** Calls a tool as the guardian's approval of it does. */
    approved: (tool: string, args: Record<string, unknown>) =>
      withForwardedApprovalId("approved", () => action(tool).execute(args, {} as never)),
    close: test.close,
  };
}
