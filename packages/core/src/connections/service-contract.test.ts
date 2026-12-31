// What the connection layer asks of a service, member by member. `pnpm typecheck` fails here
// when a member joins one of these types, and when a listed one is gone. The contract is being
// cut down to what means something for any service (rome-os/rome#4387), so these lists only get
// shorter. What is true of a few services is a contract that its reader declares, or a table
// where Rome decides it.

import { expect, it } from "@rstest/core";
import type { ServiceAdapter, ServiceClient } from "./service-adapter.js";
import type { SetupGrant } from "./setup/types.js";
import type { AuthScheme, ConnectionDescriptor } from "./types.js";

/** Every member of `T`, each arm of a union included. */
type Members<T> = Record<T extends unknown ? keyof T : never, true>;
type Capabilities = ConnectionDescriptor["capabilities"];

const CONTRACT = {
  ConnectionDescriptor: {
    connectionKind: true,
    label: true,
    agentSummary: true,
    grant: true,
    reviveProfile: true,
    settingsToCheck: true,
    chatLinkOf: true,
    mentionedBy: true,
    custody: true,
    onDisconnect: true,
    deprecated: true,
    added: true,
    unlisted: true,
    finishesOn: true,
    needsRomeCloud: true,
    romesOwnAccount: true,
    accountIdOf: true,
    knowsAgain: true,
    link: true,
    startsWithConcierge: true,
    chatRules: true,
    autoFollow: true,
    oldCalls: true,
    accountText: true,
    intro: true,
    capabilities: true,
    adapter: true,
    serviceId: true,
    address: true,
    auth: true,
  } satisfies Members<ConnectionDescriptor>,
  "ConnectionDescriptor.added": { host: true, lets: true, open: true } satisfies Members<
    NonNullable<ConnectionDescriptor["added"]>
  >,
  "ConnectionDescriptor.custody": { sync: true, clear: true, usage: true } satisfies Members<
    NonNullable<ConnectionDescriptor["custody"]>
  >,
  "ConnectionDescriptor.autoFollow": { kinds: true, intro: true, failed: true } satisfies Members<
    NonNullable<ConnectionDescriptor["autoFollow"]>
  >,
  "ConnectionDescriptor.capabilities": {
    messaging: true,
    actor: true,
  } satisfies Members<Capabilities>,
  "ConnectionDescriptor.capabilities.actor": { build: true } satisfies Members<
    NonNullable<Capabilities["actor"]>
  >,
  AuthScheme: { setup: true, renew: true } satisfies Members<AuthScheme>,
  ServiceAdapter: {
    requestAccess: true,
    renewAccess: true,
    revokeAccess: true,
    tools: true,
    pulls: true,
    events: true,
    isOf: true,
    createClient: true,
    followWhileBroken: true,
  } satisfies Members<ServiceAdapter>,
  "ServiceAdapter.pulls": { granted: true } satisfies Members<NonNullable<ServiceAdapter["pulls"]>>,
  ServiceClient: {
    callTool: true,
    pull: true,
    listTools: true,
    followEvents: true,
    close: true,
  } satisfies Members<ServiceClient>,
  SetupGrant: {
    credential: true,
    profile: true,
    connectedBy: true,
    added: true,
    summary: true,
  } satisfies Members<SetupGrant>,
  "SetupGrant.credential": { material: true, expiresAt: true } satisfies Members<
    SetupGrant["credential"]
  >,
  "SetupGrant.connectedBy": { id: true } satisfies Members<NonNullable<SetupGrant["connectedBy"]>>,
  "SetupGrant.added": { address: true, name: true, tools: true } satisfies Members<
    NonNullable<SetupGrant["added"]>
  >,
};

it("lists every member of the contract", () => {
  expect(CONTRACT).toBeDefined();
});
