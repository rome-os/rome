import { Effect } from "effect";
import { describe, expect, it, rs } from "@rstest/core";
import { approvalOf, callTool, GUARDIAN_TURN } from "../apps/actions/agent-tool-contract.js";
import type { ToolTurn } from "../apps/actions/agent-tool.js";
import {
  changeListening,
  type ConnectionToolDeps,
  disconnectService,
  type ListedConnection,
  readConnections,
  stopTrustingCommunity,
  trustCommunity,
} from "./agent-tools.js";
import { notionKind } from "./notion/kind.js";
import { ConnectionRegistry } from "./registry.js";
import { DrizzleConnectionsRepository } from "./repository-db.js";
import { copying, makeCopiedGrant } from "./test-fixtures.js";
import type { Connection } from "./types.js";
import { createTestDb } from "../test/db.js";
import { fakeRegistry, messagingOver } from "../test/fake-connections.js";

const unlocked = { state: "unlocked" } as const;
const unsupported = { state: "unsupported" } as const;

// Two rows as `GET /api/connections` lists them, with the fields the page reads
// beyond what the agent gets: the connect link, live setups, per-grant state.
const slack = {
  id: "conn-slack",
  connectionKind: "slack",
  label: "slack",
  kindLabel: "Slack",
  state: "working",
  grants: { bot: "authorized" },
  display: {
    bot: { displayName: "Acme", handle: "acme", email: null, avatarUrl: "https://x/a.png" },
  },
  capabilities: { chat: unlocked, act: unlocked, watch: unsupported },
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
    getDescriptor: rs.fn(() => ({ label: "Slack", onDisconnect: () => Effect.void }) as never),
    disconnect: rs.fn(async () => ({})),
  };
  // Access's record, which the wiring hands in.
  const trusted = new Set<string>();
  const deps: ConnectionToolDeps = {
    connections: async () => [slack, github],
    registry,
    messaging: messagingOver(fakeRegistry([])),
    communities: async () => ({ communities: [], complete: true }),
    trust: {
      trust: async (id) => void trusted.add(id),
      stopTrusting: async (id) => void trusted.delete(id),
    },
    ...overrides,
  };
  const ops = {
    read: (input: Record<string, unknown>) => callTool(readConnections, deps, input),
    disconnect: (input: Record<string, unknown>) => callTool(disconnectService, deps, input),
    approval: (input: Record<string, unknown>) => approvalOf(disconnectService, deps, input),
    trust: (input: Record<string, unknown>, turn?: ToolTurn) =>
      callTool(trustCommunity, deps, input, turn),
    stop: (input: Record<string, unknown>, turn?: ToolTurn) =>
      callTool(stopTrustingCommunity, deps, input, turn),
  };
  return { ops, registry, trusted, deps };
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
        communities: [],
        communitiesComplete: true,
        spacesComplete: true,
      },
    });
  });

  it("carries no link, setup or grant of the page's rows", async () => {
    const { ops } = operations();

    const text = JSON.stringify(await ops.read({}));

    for (const field of ["/api/oauth", "setup-1", "authorized", "avatar", "grants"]) {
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

  it("lists the communities Rome's official apps are in, and whether the list is complete", async () => {
    const family = { installationId: "inst-family", name: "Family", trusted: true };

    const partial = await operations({
      communities: async () => ({ communities: [family], complete: false }),
    }).ops.read({});

    expect(partial).toMatchObject({
      status: "ok",
      data: { communities: [family], communitiesComplete: false },
    });
  });

  it("still reads the connections when listing the communities fails", async () => {
    const failing = await operations({
      communities: async () => {
        throw new Error("database is locked");
      },
    }).ops.read({});

    expect(failing).toMatchObject({
      status: "ok",
      data: { connections: [expect.anything()], communities: [], communitiesComplete: false },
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
    expect(registry.disconnect).toHaveBeenCalledWith("conn-slack", {});
  });

  it("clears the access kept outside the connection, as the page's Disconnect does", async () => {
    // A GitHub token file and `gh` login are such access: ending only the
    // connection would leave them working.
    const { db, close } = createTestDb();
    try {
      const registry = new ConnectionRegistry({ repository: new DrizzleConnectionsRepository(db) });
      const { descriptor, copies, userCredential } = makeCopiedGrant();
      registry.register(descriptor);
      copying(registry, copies);
      const conn = await registry.connect("fake-oauth-provider");
      await registry.giveGrant(conn.connectionKind, conn.id, "user", userCredential());
      const deps = { ...operations().deps, connections: async () => [], registry };

      const result = await callTool(disconnectService, deps, { connectionId: conn.id });

      expect(result).toMatchObject({ status: "ok", data: { disconnected: true } });
      expect(copies.clears).toBe(1);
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

  // The person's and the workspace's name are the same in both.
  it("tells two accounts of one name apart on the card and in the list", async () => {
    const emails = { work: "yu@acme.com", home: "yu@home.example" };
    const listed = Object.entries(emails).map(([id, email]) => ({
      id,
      connectionKind: "notion",
      label: "notion",
      kindLabel: "Notion",
      state: "working" as const,
      display: { user: { displayName: "Yu Zhang", handle: "Acme", email } },
      capabilities: {
        chat: { state: "unsupported" as const },
        act: { state: "unlocked" as const },
        watch: { state: "unsupported" as const },
      },
    }));
    const registry = {
      all: () =>
        Object.entries(emails).map(
          ([id, email]) =>
            ({
              id,
              connectionKind: "notion",
              profile: { subject: id, login: "Acme", email, displayName: "Yu Zhang" },
            }) as unknown as Connection,
        ),
      getDescriptor: () => ({ label: "Notion", accountText: notionKind.accountText }) as never,
      disconnect: async () => ({}),
    };
    const { ops } = operations({ connections: async () => listed, registry });
    expect(await ops.approval({ connectionId: "home" })).toMatchObject({
      title: "Disconnect Notion (Acme (yu@home.example))",
    });
    expect(await ops.read({})).toMatchObject({
      data: {
        connections: [
          { connectionId: "work", account: { name: "Acme (yu@acme.com)" } },
          { connectionId: "home", account: { name: "Acme (yu@home.example)" } },
        ],
      },
    });
    const alone = operations({ connections: async () => [listed[1]!], registry });
    expect(await alone.ops.approval({ connectionId: "home" })).toMatchObject({
      title: "Disconnect Notion (Yu Zhang)",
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

const MEMBER_TURN: ToolTurn = {
  actor: { kind: "visitor", accountId: "acct-ada", email: "ada@example.com" },
  channelContext: { channel: "discord-app", threadId: "family-chat" },
};
const COMMUNITY_TURN: ToolTurn = {
  actor: {
    kind: "community",
    account: { platform: "discord", id: "tao" },
    installationId: "inst-family",
    role: "member",
  },
  channelContext: { channel: "discord-app", threadId: "family-chat" },
};

describe("trusting a community from a chat", () => {
  const inFamilyAndWork = async () => ({
    communities: [
      { installationId: "inst-family", name: "Family", trusted: false },
      { installationId: "inst-work", name: "Work", trusted: false },
    ],
    complete: true,
  });

  it("trusts whichever community Rome is in that it is given, whoever asks", async () => {
    const { ops, trusted } = operations({ communities: inFamilyAndWork });

    expect(await ops.trust({ installationId: "inst-family" }, GUARDIAN_TURN)).toEqual({
      status: "ok",
      data: { installationId: "inst-family", trusted: true },
    });
    await ops.trust({ installationId: "inst-work" }, MEMBER_TURN);

    expect([...trusted]).toEqual(["inst-family", "inst-work"]);
  });

  it("takes the community a community account's message came from when none is named", async () => {
    const { ops, trusted } = operations({ communities: inFamilyAndWork });

    await ops.trust({}, COMMUNITY_TURN);
    expect([...trusted]).toEqual(["inst-family"]);

    expect(await ops.stop({}, COMMUNITY_TURN)).toEqual({
      status: "ok",
      data: { installationId: "inst-family", trusted: false },
    });
    expect([...trusted]).toEqual([]);
  });

  it("takes a named community over the one a community account's message came from", async () => {
    const { ops, trusted } = operations({ communities: inFamilyAndWork });
    trusted.add("inst-family");

    await ops.trust({ installationId: "inst-work" }, COMMUNITY_TURN);
    expect([...trusted]).toEqual(["inst-family", "inst-work"]);

    await ops.stop({ installationId: "inst-work" }, COMMUNITY_TURN);
    expect([...trusted]).toEqual(["inst-family"]);
  });

  it("asks for the installation when the message reports no community", async () => {
    const { ops, trusted } = operations({ communities: inFamilyAndWork });

    expect(await ops.trust({}, MEMBER_TURN)).toMatchObject({
      status: "error",
      error: expect.stringContaining("system:read_connections"),
    });
    expect(await ops.stop({ installationId: " " })).toMatchObject({ status: "error" });
    expect([...trusted]).toEqual([]);
  });

  it("refuses to trust a community Rome is not in now, or when Rome Cloud cannot say", async () => {
    const left = operations({ communities: async () => ({ communities: [], complete: true }) });
    expect(await left.ops.trust({}, COMMUNITY_TURN)).toMatchObject({
      status: "error",
      error: expect.stringContaining("not in a community"),
    });

    const unknown = operations({
      communities: async () => ({ communities: [], complete: false }),
    });
    expect(await unknown.ops.trust({ installationId: "inst-family" })).toMatchObject({
      status: "error",
      error: expect.stringContaining("can't tell"),
    });
    expect([...left.trusted, ...unknown.trusted]).toEqual([]);
  });

  it("trusts a community one app lists while another cannot say, as the dashboard does", async () => {
    const { ops, trusted } = operations({
      communities: async () => ({
        communities: [{ installationId: "inst-family", name: "Family", trusted: false }],
        complete: false,
      }),
    });

    expect(await ops.trust({ installationId: "inst-family" })).toMatchObject({ status: "ok" });
    expect([...trusted]).toEqual(["inst-family"]);
  });

  it("stops trusting a community Rome has left", async () => {
    const { ops, trusted } = operations({
      communities: async () => ({ communities: [], complete: true }),
    });
    trusted.add("inst-gone");

    expect(await ops.stop({ installationId: "inst-gone" })).toMatchObject({ status: "ok" });
    expect([...trusted]).toEqual([]);
  });
});

describe("where Rome listens", () => {
  /** Rome with a Discord account in the server Lab, a whole Slack workspace, and
   *  a person's own account. */
  function rome() {
    const discordApp = { down: false };
    const send = async () => ({ messageId: "sent" });
    const messaging = messagingOver(
      fakeRegistry([
        {
          id: "conn-discord",
          connectionKind: "discord_app",
          whose: "rome",
          client: {
            send,
            spaces: {
              list: async () => [
                { id: "lab", name: "Lab" },
                { id: "direct", name: "Direct messages" },
              ],
            },
          },
          works: () => !discordApp.down,
        },
        {
          id: "conn-slack",
          connectionKind: "slack",
          whose: "rome",
          client: { send },
          works: () => false,
        },
        { id: "conn-mine", connectionKind: "telegram_user", whose: "person", client: { send } },
      ]),
      (id) => ({ platform: id, id: `${id}-account` }),
    );
    const row = (id: string): ListedConnection => ({ ...slack, id });
    const { deps } = operations({
      connections: async () => [row("conn-discord"), row("conn-slack"), row("conn-mine")],
      messaging,
    });
    return {
      discordApp,
      deps,
      change: (connectionId: string, spaceId: string, listening: boolean) =>
        callTool(changeListening, deps, { connectionId, spaceId, listening }),
      read: async () => {
        const result = await callTool(readConnections, deps, {});
        const { connections, spacesComplete } = (
          result as {
            data: {
              connections: Array<{ connectionId: string; spaces?: unknown }>;
              spacesComplete: boolean;
            };
          }
        ).data;
        return {
          spacesComplete,
          ...Object.fromEntries(connections.map((c) => [c.connectionId, c.spaces])),
        };
      },
    };
  }
  const lab = { spaceId: "lab", name: "Lab" };
  const direct = { spaceId: "direct", name: "Direct messages", listening: true };
  const workspace = { spaceId: "conn-slack-account", name: null };

  it("reads each space with its connection, and none for a person's own account", async () => {
    expect(await rome().read()).toEqual({
      spacesComplete: true,
      "conn-discord": [{ ...lab, listening: true }, direct],
      "conn-slack": [{ ...workspace, listening: true }],
      "conn-mine": undefined,
    });
  });

  it("turns off the one space named, and on again, also while the sign-in is broken", async () => {
    const { change, read } = rome();

    expect(await change("conn-discord", "lab", false)).toEqual({
      status: "ok",
      data: { connectionId: "conn-discord", ...lab, listening: false },
    });
    expect(await change("conn-slack", "conn-slack-account", false)).toMatchObject({ status: "ok" });
    expect(await read()).toMatchObject({
      "conn-discord": [{ ...lab, listening: false }, direct],
      "conn-slack": [{ ...workspace, listening: false }],
    });

    await change("conn-discord", "lab", true);
    expect(await read()).toMatchObject({ "conn-discord": [{ ...lab, listening: true }, direct] });
  });

  it("refuses a space it does not list, and says when the list may lack it", async () => {
    const { change, discordApp, read } = rome();

    for (const [connectionId, spaceId] of [
      ["conn-discord", "labs"],
      ["conn-slack", "lab"],
      ["conn-mine", "conn-mine-account"],
    ]) {
      const result = await change(connectionId, spaceId, false);
      expect(result.status === "error" && result.error).toContain("system:read_connections");
      expect(result.status === "error" && result.error).not.toContain("right now");
    }
    discordApp.down = true;
    expect(await change("conn-discord", "lab", false)).toMatchObject({
      status: "error",
      error: expect.stringContaining("right now"),
    });

    discordApp.down = false;
    expect(await read()).toMatchObject({ "conn-discord": [{ ...lab, listening: true }, direct] });
  });

  it("still reads the connections when listing the spaces fails", async () => {
    const { deps } = rome();
    const messaging = { ...deps.messaging, spaces: () => Effect.die(new Error("locked")) };

    expect(await callTool(readConnections, { ...deps, messaging }, {})).toMatchObject({
      status: "ok",
      data: { connections: { length: 3 }, spacesComplete: false },
    });
  });
});
