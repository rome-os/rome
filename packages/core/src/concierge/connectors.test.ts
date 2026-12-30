import { describe, expect, it } from "@rstest/core";
import type { ConciergeConnectorDto } from "@rome/api-types/concierge";
import { agentViewOf, mergeConnectors, watchCapabilityStatus } from "./connectors.js";
import type { WatchSource } from "./watch-sources.js";

const mailbox = (status: WatchSource["status"], statusReason?: string): WatchSource => ({
  source: "google",
  label: "Gmail",
  status,
  ...(statusReason ? { statusReason } : {}),
  listen: async () => ({ ok: true, release: async () => {} }),
});

describe("watchCapabilityStatus", () => {
  it("maps a mailbox's watch status onto the connection model", () => {
    expect(watchCapabilityStatus(mailbox("ready"))).toEqual({ state: "unlocked" });
    expect(watchCapabilityStatus(mailbox("not_connected", "Gmail is not connected."))).toEqual({
      state: "needs-auth",
      missingGrants: [],
    });
    // Connected but unable to receive events: unlocked, degraded with the reason.
    expect(watchCapabilityStatus(mailbox("no_relay", "No relay mailbox."))).toEqual({
      state: "unlocked",
      degradation: { reason: "No relay mailbox." },
    });
    expect(watchCapabilityStatus(mailbox("error"))).toEqual({
      state: "unlocked",
      degradation: { reason: "error" },
    });
  });
});

describe("agentViewOf", () => {
  const github: ConciergeConnectorDto = {
    service: "github",
    label: "GitHub",
    icon: "brand:github",
    iconUrl: "/service-icons/brand-github.png?v=1",
    iconDarkUrl: "/service-icons/brand-github-dark.png?v=2",
    origin: "connection",
    connectionId: "c1",
    state: "working",
    account: "dana",
    connect: null,
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unlocked" },
      watch: {
        state: "unlocked",
        target: { format: "owner/repo", example: "acme/widgets" },
        kinds: [{ kind: "pr", label: "Pull requests", default: true }],
        options: [],
        follows: [],
      },
    },
  };
  const gmail: ConciergeConnectorDto = {
    ...github,
    service: "gmail",
    label: "gmail",
    origin: "composio",
    connectionId: null,
    state: null,
    account: null,
    connect: { kind: "dashboard" },
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "needs-auth", missingGrants: [] },
      watch: { state: "unsupported" },
    },
  };
  const rules = { quietHours: null };

  it("leaves out what only a client needs, and the watch catalog", () => {
    expect(agentViewOf({ connectors: [github, gmail], rules })).toEqual({
      connectors: [
        {
          service: "github",
          label: "GitHub",
          state: "working",
          account: "dana",
          capabilities: {
            chat: { state: "unsupported" },
            act: { state: "unlocked" },
            watch: { state: "unlocked", follows: [] },
          },
        },
        {
          service: "gmail",
          state: null,
          capabilities: {
            chat: { state: "unsupported" },
            act: { state: "needs-auth", missingGrants: [] },
            watch: { state: "unsupported" },
          },
        },
      ],
      rules,
    });
  });

  it("answers one service with its catalog, and refuses one it does not list", () => {
    const one = agentViewOf({ connectors: [github, gmail], rules }, "github");
    expect(one.connectors).toHaveLength(1);
    expect(one.connectors[0]?.capabilities.watch).toEqual(github.capabilities.watch);
    expect(() => agentViewOf({ connectors: [github], rules }, "slack")).toThrow(/No service slack/);
  });

  it("keeps origin where a toolkit and a connection share a name", () => {
    const toolkit = { ...gmail, service: "github" };
    const view = agentViewOf({ connectors: [github, toolkit], rules });
    expect(view.connectors.map((entry) => entry.origin)).toEqual(["connection", "composio"]);
  });
});

type ConnectionView = Parameters<typeof mergeConnectors>[0]["connections"][number];

const view = (connectionKind: string, state: ConnectionView["state"]) =>
  ({
    id: state ? `c-${connectionKind}` : null,
    connectionKind,
    kindLabel: connectionKind,
    state,
    display: {},
    account: null,
    connect: null,
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
  }) as unknown as ConnectionView;

describe("mergeConnectors, a mailbox and the connections", () => {
  const follow = { target: "me@example.com" } as never;
  const list = mergeConnectors({
    connections: [view("google", "working"), view("github_app", "working")],
    services: [],
    sources: [mailbox("ready")],
    followsOf: () => [follow],
  });
  const watchOf = (service: string) =>
    list.find((entry) => entry.service === service)?.capabilities.watch;

  it("shows each of two mailboxes at its own connection", () => {
    const [first, second] = ["a", "b"].map((id) => ({ ...view("google", "working"), id }));
    const both = mergeConnectors({
      connections: [first!, second!],
      services: [],
      sources: ["b", "a"].map((connectionId) => ({ ...mailbox("ready"), connectionId })),
      followsOf: ({ connectionId }) => [{ target: connectionId } as never],
    });
    expect(both.map(({ capabilities }) => capabilities.watch.follows)).toEqual([
      [{ target: "a" }],
      [{ target: "b" }],
    ]);
  });

  it("can be followed only at the connection of its own kind", () => {
    expect(watchOf("google")).toMatchObject({ state: "unlocked", follows: [follow] });
    expect(watchOf("github_app")).toEqual({ state: "unsupported" });
  });
});

describe("mergeConnectors, several accounts of a service", () => {
  it("lists a broken account before the others of its service, and moves no service", () => {
    const list = mergeConnectors({
      connections: [
        view("github_app", "working"),
        view("github_app", "broken"),
        view("notion", "broken"),
      ],
      services: [],
      sources: [],
      followsOf: () => [],
    });
    expect(list.map(({ service, state }) => [service, state])).toEqual([
      ["github_app", "broken"],
      ["github_app", "working"],
      ["notion", "broken"],
    ]);
  });
});

describe("mergeConnectors, how a client starts a connection", () => {
  const view = (fields: Partial<ConnectionView>) =>
    ({
      id: null,
      connectionKind: "github",
      kindLabel: "GitHub",
      state: null,
      display: {},
      account: null,
      connect: null,
      capabilities: {
        chat: { state: "unsupported" },
        act: { state: "unsupported" },
        watch: { state: "unsupported" },
      },
      ...fields,
    }) as unknown as ConnectionView;
  const connectOf = (fields: Partial<ConnectionView>) =>
    mergeConnectors({
      connections: [view(fields)],
      services: [],
      sources: [],
      followsOf: () => [],
    })[0]?.connect;
  const hint = { url: "https://cloud.test/connect", available: true, unavailableReason: null };

  it("names where the setup starts: the account to fix it, or the kind to connect one", () => {
    expect(connectOf({ connect: hint } as never)).toMatchObject({
      kind: "rome_oauth",
      start: "/api/connections/github/start",
    });
    expect(connectOf({ id: "c-1", state: "broken", connect: hint } as never)).toMatchObject({
      start: "/api/connections/c-1/start",
    });
  });

  it("starts a record a disconnect left with no access at its kind", () => {
    expect(connectOf({ id: "c-2", state: null, connect: hint } as never)).toMatchObject({
      start: "/api/connections/github/start",
    });
  });

  it("names no start for a connection this Rome cannot make", () => {
    const entry = connectOf({
      connect: { url: null, available: false, unavailableReason: "Not set up" },
    } as never);
    expect(entry).toEqual({
      kind: "rome_oauth",
      url: null,
      available: false,
      unavailableReason: "Not set up",
    });
  });
});
