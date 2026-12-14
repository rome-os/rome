// What agents do with connections: read what is connected and whether it
// works, and disconnect one. The Connections page reads the same projection
// (`GET /api/connections`) and disconnects through the same operation
// (disconnect.ts). Connecting is `connect_service`'s card (connect-card.ts).
// Vocabulary: docs/design/connections.md. How a tool is declared:
// docs/concepts/actions.md#core-agent-tools.

import { z } from "zod";
import { agentToolsOf, toolError } from "../apps/actions/agent-tool.js";
import { disconnectConnection } from "./disconnect.js";
import type { GithubAppInstall } from "./github-app/install.js";
import type { ConnectionRegistry } from "./registry.js";
import type { SetupManager } from "./setup/manager.js";
import type { CapabilityStatus, ConnectionState } from "./types.js";

/** A connection as `GET /api/connections` lists it, in the fields the agent
 *  reads. `id` is null for a kind the guardian never connected. */
export interface ListedConnection {
  id: string | null;
  connectionKind: string;
  label: string;
  kindLabel: string;
  state: ConnectionState | null;
  display: Record<
    string,
    { displayName: string | null; handle: string | null; email: string | null } | null
  >;
  capabilities: Record<"chat" | "act" | "watch", CapabilityStatus>;
  /** The agent linked to the connected account; null for none, absent for a
   *  kind whose accounts take no agent. */
  agent?: string | null;
  /** Rome's GitHub App only: where it is installed, and what it asks for. */
  install?: GithubAppInstall;
}

export interface ConnectionToolDeps {
  /** The connections, as `GET /api/connections` lists them. */
  connections: () => Promise<ListedConnection[]>;
  registry: Pick<ConnectionRegistry, "all" | "getDescriptor" | "disconnect">;
  /** The setups, so a disconnect cancels one still running on the connection. */
  setups?: Pick<SetupManager, "cancelActive">;
}

const agentTool = agentToolsOf<ConnectionToolDeps>();

const connectionId = z.string().describe("The connection's id, from read_connections.");

export const readConnections = agentTool({
  name: "system:read_connections",
  description:
    "See what is connected to Rome and whether each connection works, with the account each one reaches. Use it when someone asks what is connected, whether a service such as Slack or Google is connected, or why a connection is not working, and to find a connection's id before disconnecting it. To connect a kind listed under notConnected, call connect_service with that kind; for a kind connect_service does not take, the guardian connects it in Settings › Connections. GitHub (by repository) also lists githubApp: needsApproval names each installation that has not approved permissions Rome's GitHub App asks for, with the page where the account's owner approves them (null when unknown), and accountPermissions the account permissions the app asks for, such as gists, which a connection made before the app asked for them lacks until the guardian connects again",
  sideEffects: "read-only",
  input: z.object({}),
  run: async (_input, { deps }) => {
    const listed = await deps.connections();
    return {
      connections: listed.filter((c) => c.id !== null).map(forAgent),
      notConnected: listed
        .filter((c) => c.id === null)
        .map((c) => ({ kind: c.connectionKind, name: c.kindLabel })),
    };
  },
});

export const disconnectService = agentTool({
  name: "system:disconnect_service",
  description:
    "Disconnect one service from Rome, such as a Slack workspace or a Google account, so Rome no longer has access to it. Use it when someone asks to disconnect, unlink or remove a connection. The guardian approves it on a card first. Find the connection's id with system:read_connections",
  sideEffects: "write",
  input: z.object({ connectionId }),
  approval: async (input, { deps }) => {
    const id = input.connectionId.trim();
    const found = (await deps.connections()).find((c) => c.id !== null && c.id === id);
    if (!found) return { title: "Disconnect a connection", summary: notFound(id) };
    const account = accountName(found);
    const what = `${found.kindLabel}${account ? ` (${account})` : ""}`;
    return {
      title: `Disconnect ${what}`,
      summary: `Rome loses its access to ${what}. To use it again, you connect it again in Settings › Connections.`,
    };
  },
  run: async (input, { deps }) => {
    const id = input.connectionId.trim();
    if (!id) return toolError(notFound(id));
    const outcome = await disconnectConnection(deps.registry, deps.setups, id);
    if (outcome.status === "not-found") return toolError(notFound(id));
    const { connection, warning } = outcome;
    return {
      connectionId: connection.id,
      kind: connection.connectionKind,
      name: deps.registry.getDescriptor(connection.connectionKind)?.label ?? connection.label,
      disconnected: true,
      ...(warning ? { warning } : {}),
    };
  },
});

/** The Connections page's agent tools. */
export const connectionTools = [readConnections, disconnectService];

/** What the agent needs of one connection: what it is, whether it works,
 *  the account it reaches and what it lets Rome do. No credential is listed. */
function forAgent(c: ListedConnection) {
  const capabilities: Partial<Record<"chat" | "act" | "watch", CapabilityStatus["state"]>> = {};
  for (const name of ["chat", "act", "watch"] as const) {
    const state = c.capabilities[name]?.state;
    if (state && state !== "unsupported") capabilities[name] = state;
  }
  return {
    connectionId: c.id,
    kind: c.connectionKind,
    name: c.kindLabel,
    // The guardian's own name for it, when they renamed it.
    ...(c.label !== c.connectionKind && c.label !== c.kindLabel ? { label: c.label } : {}),
    // A connection a disconnect kept with no access has no state.
    state: c.state ?? "not_connected",
    account: {
      name: accountName(c),
      ...(c.agent !== undefined ? { agent: c.agent } : {}),
    },
    capabilities,
    ...(c.install ? { githubApp: githubAppForAgent(c.install) } : {}),
  };
}

/** What Rome's GitHub App waits on before a permission it asks for works:
 *  an owner's approval on GitHub, or for an account permission, connecting
 *  again. Null where GitHub did not answer. */
function githubAppForAgent(install: GithubAppInstall) {
  const known = install.accounts !== null && install.accountPermissions !== null;
  return {
    needsApproval: known
      ? (install.accounts ?? [])
          .filter((account) => account.newPermissions?.length)
          .map((account) => ({
            account: account.login,
            organization: account.organization,
            permissions: account.newPermissions,
            approveAt: account.settingsUrl,
          }))
      : null,
    accountPermissions: install.accountPermissions,
  };
}

function accountName(c: ListedConnection): string | null {
  for (const display of Object.values(c.display)) {
    const name = display?.displayName ?? display?.handle ?? display?.email;
    if (name) return name;
  }
  return null;
}

function notFound(connectionId: string): string {
  return connectionId
    ? `No connection found with id "${connectionId}". Use system:read_connections to find the right id.`
    : "Pass the connection's id as connectionId. Find it with system:read_connections.";
}
