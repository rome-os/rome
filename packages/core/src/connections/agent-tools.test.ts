import { describe, expect, it, rs } from "@rstest/core";
import { approvalOf, callTool } from "../apps/actions/agent-tool-contract.js";
import {
  type ConnectionToolDeps,
  disconnectService,
  type ListedConnection,
  readConnections,
} from "./agent-tools.js";
import { ConnectionRegistry } from "./registry.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { makeCustodyGrant } from "./test-fixtures.js";
import type { Connection } from "./types.js";
import { createTestDb } from "../test/db.js";

const unlocked = { state: "unlocked" } as const;
const unsupported = { state: "unsupported" } as const;

// Two rows as `GET /api/connections` lists them, with the fields the page reads
// beyond what the agent gets: the connect link, live setups, per-grant state.
const slack = {
  id: "conn-slack",
  connectionKind: "slack",
  service: "slack",
  label: "slack",
  kindLabel: "Slack",
  state: "working",
  grants: { bot: "authorized" },
  display: {
    bot: { displayName: "Acme", handle: "acme", email: null, avatarUrl: "https://x/a.png" },
  },
  capabilities: { chat: unlocked, act: unlocked, watch: unsupported, talk: unlocked },
  connect: { url: "/api/oauth/slack/start", available: true, unavailableReason: null },
  setups: { bot: "setup-1" },
  agent: "main",
} as ListedConnection;
const github = {
  id: null,
  connectionKind: "github",
  label: "github",
  kindLabel: "GitHub",
  state: null,
  display: { oauth: null },
  capabilities: {
    chat: unsupported,
    act: { state: "needs-auth", missingGrants: ["oauth"] },
    watch: unsupported,
  },
} as ListedConnection;

function operations(overrides: Partial<ConnectionToolDeps> = {}) {
  const connection = { id: "conn-slack", connectionKind: "slack", label: "slack" } as Connection;
  const registry = {
    all: rs.fn(() => [connection]),
    getDescriptor: rs.fn(() => ({ label: "Slack", onDisconnect: async () => {} }) as never),
    disconnect: rs.fn(async () => ({})),
  };
  const deps: ConnectionToolDeps = {
    connections: async () => [slack, github],
    registry,
    ...overrides,
  };
  const ops = {
    read: (input: Record<string, unknown>) => callTool(readConnections, deps, input),
    disconnect: (input: Record<string, unknown>) => callTool(disconnectService, deps, input),
    approval: (input: Record<string, unknown>) => approvalOf(disconnectService, deps, input),
  };
  return { ops, registry };
}

describe("reading the connections", () => {
  it("lists each connection with its kind, state and account, and the kinds not connected", async () => {
    const { ops } = operations();

    expect(await ops.read({})).toEqual({
      status: "ok",
      data: {
        connections: [
          {
            connectionId: "conn-slack",
            kind: "slack",
            name: "Slack",
            state: "working",
            account: { name: "Acme", agent: "main" },
            capabilities: { chat: "unlocked", act: "unlocked" },
          },
        ],
        notConnected: [{ kind: "github", name: "GitHub" }],
      },
    });
  });

  it("carries no link, setup or grant of the page's rows", async () => {
    const { ops } = operations();

    const text = JSON.stringify(await ops.read({}));

    for (const field of ["/api/oauth", "setup-1", "authorized", "avatar", "grants", "talk"]) {
      expect(text).not.toContain(field);
    }
  });
  it("says what Rome's GitHub App waits on: an owner's approval, or connecting again", async () => {
    const githubApp = {
      id: "conn-github-app",
      connectionKind: "github_app",
      label: "github_app",
      kindLabel: "GitHub (by repository)",
      state: "working",
      display: { oauth: { displayName: "Jessie-QingYu", handle: null, email: null } },
      capabilities: { chat: unsupported, act: unlocked, watch: unlocked },
      install: {
        url: "https://github.com/apps/rome-os/installations/new",
        installations: 2,
        accounts: [
          {
            login: "Jessie-QingYu",
            allRepositories: true,
            repositories: null,
            repositoryCount: null,
            organization: false,
            settingsUrl: "https://github.com/settings/installations/1",
            newPermissions: [],
          },
          {
            login: "rome-os",
            allRepositories: true,
            repositories: null,
            repositoryCount: null,
            organization: true,
            settingsUrl: "https://github.com/organizations/rome-os/settings/installations/2",
            newPermissions: ["actions", "members"],
          },
        ],
        accountPermissions: ["emails", "gists"],
      },
    } as ListedConnection;
    const { ops } = operations({ connections: async () => [githubApp] });

    const read = (await ops.read({})) as { data: { connections: Record<string, unknown>[] } };
    expect(read.data.connections[0].githubApp).toEqual({
      needsApproval: [
        {
          account: "rome-os",
          organization: true,
          permissions: ["actions", "members"],
          approveAt: "https://github.com/organizations/rome-os/settings/installations/2",
        },
      ],
      accountPermissions: ["emails", "gists"],
    });
  });
});

describe("disconnecting a connection", () => {
  it("disconnects through the operation the Connections page uses", async () => {
    const { ops, registry } = operations();

    expect(await ops.disconnect({ connectionId: "conn-slack" })).toEqual({
      status: "ok",
      data: { connectionId: "conn-slack", kind: "slack", name: "Slack", disconnected: true },
    });
    expect(registry.disconnect).toHaveBeenCalledWith("conn-slack");
  });

  it("clears the access kept outside the connection, as the page's Disconnect does", async () => {
    // A GitHub token file and `gh` login are such access: ending only the
    // connection would leave them working.
    const { db, close } = createTestDb();
    try {
      const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
      const { descriptor, custody, userCredential } = makeCustodyGrant();
      registry.register(descriptor);
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
      const deps: ConnectionToolDeps = { connections: async () => [], registry };

      const result = await callTool(disconnectService, deps, { connectionId: conn.id });

      expect(result).toMatchObject({ status: "ok", data: { disconnected: true } });
      expect(custody.clears).toBe(1);
      expect(registry.all()).toEqual([]);
    } finally {
      close();
    }
  });

  it("passes on the warning when the service may still hold Rome's access", async () => {
    const { ops, registry } = operations();
    registry.disconnect.mockImplementation(async () => ({ notTakenBack: "Slack was down" }));

    const result = await ops.disconnect({ connectionId: "conn-slack" });

    expect(result).toMatchObject({
      status: "ok",
      data: { warning: expect.stringContaining("Slack was down") },
    });
  });

  it("names system:read_connections for an id it does not know", async () => {
    const { ops } = operations();

    const result = await ops.disconnect({ connectionId: "nope" });

    expect(result.status === "error" && result.error).toContain("system:read_connections");
  });

  it("words the approval card with the connection's service and account", async () => {
    const { ops } = operations();

    expect(await ops.approval({ connectionId: "conn-slack" })).toEqual({
      kind: "generic",
      title: "Disconnect Slack (Acme)",
      summary:
        "Rome loses its access to Slack (Acme). To use it again, you connect it again in Settings › Connections.",
    });
  });

  it("words the approval card for an id it does not know with the way to find one", async () => {
    const { ops } = operations();

    expect(await ops.approval({ connectionId: "nope" })).toMatchObject({
      title: "Disconnect a connection",
      summary: expect.stringContaining("system:read_connections"),
    });
  });
});
