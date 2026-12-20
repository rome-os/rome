import { describe, expect, it } from "@rstest/core";
import type { ConciergeConnectorDto } from "@rome/api-types/concierge";
import {
  agentViewOf,
  mergeConnectors,
  type ProviderWatchSection,
  watchCapabilityStatus,
} from "./connectors.js";

const section = (
  status: ProviderWatchSection["status"],
  statusReason?: string,
): ProviderWatchSection => ({
  service: "gmail",
  label: "Gmail",
  status,
  ...(statusReason ? { statusReason } : {}),
  target: null,
  kinds: [],
  options: [],
});

describe("watchCapabilityStatus", () => {
  it("maps a provider's watch status onto the connection model", () => {
    expect(watchCapabilityStatus(section("ready"))).toEqual({ state: "unlocked" });
    expect(watchCapabilityStatus(section("not_connected", "Gmail is not connected."))).toEqual({
      state: "needs-auth",
      missingGrants: [],
    });
    // Connected but unable to receive events: unlocked, degraded with the reason.
    expect(watchCapabilityStatus(section("no_relay", "No relay mailbox."))).toEqual({
      state: "unlocked",
      degradation: { reason: "No relay mailbox." },
    });
    expect(watchCapabilityStatus(section("error"))).toEqual({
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
  const rules = { digestTimes: ["09:00"], quietHours: null } as never;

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

describe("mergeConnectors, a watch section and the connections", () => {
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
  const google: ProviderWatchSection = { ...section("ready"), service: "google" };
  const follow = { target: "me@example.com" } as never;
  const list = mergeConnectors({
    connections: [view("google", "working"), view("github_app", "working")],
    services: [],
    watch: [google],
    followsOf: (service) => (service === "google" ? [follow] : []),
  });
  const watchOf = (service: string) =>
    list.find((entry) => entry.service === service)?.capabilities.watch;

  it("lays a section only on the connection of its own name", () => {
    expect(watchOf("google")).toMatchObject({ state: "unlocked", follows: [follow] });
    // No section names it, so it is followed through no other one.
    expect(watchOf("github_app")).toEqual({ state: "unsupported" });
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
      watch: [],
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
