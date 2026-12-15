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
    expect(one.followCard).toContain("its saved `kinds[].on`, `options` and `preference`");
    expect(one.followCard).toContain(
      "keep saved false values, empty lists and a cleared preference",
    );
    expect(one.followCard).toContain("a catalog default only for what it lacks");
    expect(one.followCard).toContain("with the guardian's asked-for changes on top");
    expect(one.followCard).toContain("optionDescriptions");
    expect(one.followCard).toContain("enum labels as value keys");
    expect(one.followCard).toContain("blank: empty");
    expect(agentViewOf({ connectors: [gmail], rules }, "gmail")).not.toHaveProperty("followCard");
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

describe("mergeConnectors, the two GitHub connections", () => {
  const view = (connectionKind: string, state: ConnectionView["state"]) =>
    ({
      id: state ? `c-${connectionKind}` : null,
      connectionKind,
      kindLabel: "GitHub",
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
  const github: ProviderWatchSection = {
    ...section("ready"),
    service: "github",
    label: "GitHub",
    target: { format: "owner/repo", example: "acme/widgets" },
  };
  const follow = { target: "acme/widgets" } as never;
  const merge = (connections: ConnectionView[]) =>
    mergeConnectors({
      connections,
      services: [],
      watch: [github],
      followsOf: (service) => (service === "github" ? [follow] : []),
    });
  const watchOf = (list: ReturnType<typeof merge>, service: string) =>
    list.find((entry) => entry.service === service)?.capabilities.watch;

  it("follows through the github source on Rome's GitHub App once it is connected", () => {
    const list = merge([view("github", null), view("github_app", "working")]);
    expect(watchOf(list, "github_app")).toMatchObject({
      state: "unlocked",
      target: github.target,
      follows: [follow],
    });
    // The follows stay under github too, where a follow row looks its source up.
    expect(watchOf(list, "github")?.follows).toEqual([follow]);
  });

  it("asks to connect Rome's GitHub App before its watch counts", () => {
    const list = merge([view("github", "working"), view("github_app", null)]);
    expect(watchOf(list, "github_app")).toMatchObject({ state: "needs-auth", follows: [] });
    expect(watchOf(list, "github")).toMatchObject({ state: "unlocked", follows: [follow] });
  });
});

describe("mergeConnectors, Notion through Rome and through Composio", () => {
  const notionView = {
    id: "c-notion",
    connectionKind: "notion",
    kindLabel: "Notion",
    state: "working",
    display: {},
    account: null,
    connect: null,
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unlocked" },
      watch: { state: "unsupported" },
    },
  } as unknown as ConnectionView;
  const notionWatch: ProviderWatchSection = {
    ...section("not_connected"),
    service: "notion",
    label: "Notion",
  };
  const list = mergeConnectors({
    connections: [notionView],
    services: [{ service: "notion", label: "Notion", state: null, connect: null }],
    watch: [notionWatch],
    followsOf: () => [],
  });

  it("leaves following Notion on the Composio toolkit, not Rome's read-and-edit connection", () => {
    const connection = list.find((entry) => entry.origin === "connection");
    const toolkit = list.find((entry) => entry.origin === "composio");
    expect(connection?.capabilities.watch).toEqual({ state: "unsupported" });
    expect(toolkit?.capabilities.watch).toMatchObject({ state: "needs-auth" });
  });
});
