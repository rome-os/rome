// What the connection layer asks of a service, member by member. `pnpm typecheck` fails here
// when a member joins one of these types, and when a listed one is gone. The contract is being
// cut down to what means something for any service (rome-os/rome#4387), so these lists only get
// shorter. What is true of a few services is a contract that its reader declares, or a table
// where Rome decides it.

import { expect, it } from "@rstest/core";
import type { Service, ServiceClient } from "./service-adapter.js";
import type { SetupGrant } from "./setup/types.js";
import type { Access, Credential } from "./types.js";

/** Every member of `T`, each arm of a union included. */
type Members<T> = Record<T extends unknown ? keyof T : never, true>;

const CONTRACT = {
  Service: {
    id: true,
    name: true,
    agentSummary: true,
    needsRomeCloud: true,
    finishesOn: true,
    signIn: true,
    renew: true,
    revoke: true,
    tools: true,
    events: true,
    open: true,
  } satisfies Members<Service>,
  ServiceClient: {
    callTool: true,
    listTools: true,
    followEvents: true,
    close: true,
  } satisfies Members<ServiceClient>,
  Access: {
    credential: true,
    account: true,
    noSignIn: true,
  } satisfies Members<Access>,
  Credential: {
    material: true,
    expiresAt: true,
    scopes: true,
  } satisfies Members<Credential>,
  SetupGrant: { access: true, summary: true } satisfies Members<SetupGrant>,
};

it("lists every member of the contract", () => {
  expect(CONTRACT).toBeDefined();
});
