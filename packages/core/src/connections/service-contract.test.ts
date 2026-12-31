// What the connection layer asks of a service, member by member. `pnpm typecheck` fails here
// when a member joins one of these types, and when a listed one is gone. What may join, and
// where the rest goes: docs/design/connections.md, "Connections declares what it asks of a service".

import { expect, it } from "@rstest/core";
import type { Service, ServiceClient } from "./service.js";
import type { SetupGrant } from "./setup/types.js";
import type { Access, Credential, Held } from "./types.js";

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
  Held: {
    credential: true,
    account: true,
    noSignIn: true,
    connection: true,
    broken: true,
    address: true,
    tools: true,
  } satisfies Members<Held>,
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
