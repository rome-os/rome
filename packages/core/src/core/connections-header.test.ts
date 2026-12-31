import { describe, expect, it } from "@rstest/core";
import { withoutRepeatedHeaders } from "../agent/index.js";
import {
  connectionsBlock,
  notConnectedServices,
  readConnectionsHeader,
  registryServices,
} from "./connections-header.js";
import { STICKY_HEADERS } from "./sticky-headers.js";

describe("the connections header", () => {
  it("lists each service with its state and account, working first", () => {
    expect(
      connectionsBlock([
        { kind: "google", label: "Gmail", state: "broken", account: "ann@example.com" },
        { kind: "github_app", label: "GitHub", state: "working", account: "ann" },
        { kind: "linear", label: "Linear", state: "working", connector: true },
      ]),
    ).toBe(
      [
        "<connections>",
        "- github_app · GitHub · working · ann",
        "- linear · Linear · working · via connector",
        "- google · Gmail · broken · ann@example.com",
        "</connections>",
      ].join("\n"),
    );
  });

  it("names the actions of a service that has tools", () => {
    expect(
      connectionsBlock([
        {
          kind: "shopify",
          label: "Shopify",
          state: "working",
          account: "acme.myshopify.com",
          service: "shopify",
        },
      ]),
    ).toContain("- shopify · Shopify · working · acme.myshopify.com · actions shopify:*");
  });

  it("says what a service can do, in its kind's own words", async () => {
    const services = await registryServices(
      {
        all: () => [
          { id: "c1", connectionKind: "google", state: () => "working" as const },
          { id: "c2", connectionKind: "telegram", state: () => "working" as const },
        ],
        getDescriptor: (kind) => ({ label: kind === "google" ? "Gmail" : "Telegram" }),
        listingOf: (kind) =>
          kind === "google" ? { agentSummary: "Reads mail. It cannot delete mail." } : {},
        grantOf: async () => null,
      },
      (id) => (id === "c1" ? { service: "gmail", account: "ann@example.com" } : undefined),
    );
    expect(connectionsBlock(services).split("\n").slice(1, -1)).toEqual([
      "- google · Gmail · working · ann@example.com · actions gmail:* · Reads mail. It cannot delete mail.",
      "- telegram · Telegram · working",
    ]);
  });

  it("lists last what Rome could connect, once for a service it reaches in two ways", async () => {
    const kinds: Record<string, object> = {
      whatsapp: { label: "WhatsApp" },
      github: { label: "GitHub", serviceId: "github" },
      github_app: { label: "GitHub (by repository)", serviceId: "github" },
      google: { label: "Gmail", serviceId: "gmail" },
      notion: { label: "Notion", serviceId: "notion" },
      agents: { label: "Agents" },
      discord: { label: "Discord (legacy)" },
      discord_app: { label: "Discord", serviceId: "discord" },
    };
    const registry = (connected: string[], left: string[] = []) => ({
      registeredKinds: () => Object.keys(kinds),
      getDescriptor: (kind: string) => kinds[kind] ?? null,
      listingOf: (kind: string) => (kind === "whatsapp" ? { agentSummary: "Reads chats." } : {}),
      all: () => [
        ...connected.map((kind) => ({
          id: kind,
          connectionKind: kind,
          state: () => "working" as const,
        })),
        ...left.map((kind) => ({ id: kind, connectionKind: kind, state: () => null })),
      ],
    });
    const offers = (kind: string) => kind !== "discord";
    const listed = await notConnectedServices(registry(["google"], ["notion"]), offers);
    expect(
      connectionsBlock([...listed, { kind: "google", label: "Gmail", state: "broken" }])
        .split("\n")
        .slice(1, -1),
    ).toEqual([
      "- google · Gmail · broken",
      "- discord_app · Discord · not connected · connect with connect_service if it takes this kind, else in Settings → Connections",
      "- github · GitHub · not connected · connect with connect_service",
      "- notion · Notion · not connected · connect with connect_service",
      "- whatsapp · WhatsApp · not connected · connect with connect_service if it takes this kind, else in Settings → Connections · Reads chats.",
    ]);
    const withApp = await notConnectedServices(registry(["github_app", "discord"]), offers);
    expect(withApp.map(({ kind }) => kind)).toEqual([
      "discord_app",
      "google",
      "notion",
      "whatsapp",
    ]);
  });

  it("lists Rome's own connection and a connector toolkit of one kind apart", () => {
    const own = { kind: "notion", label: "Notion", state: "working" as const };
    const both = connectionsBlock([own, { ...own, connector: true }]);
    expect(both).toContain(
      "- notion · Notion · working\n- notion · Notion · working · via connector",
    );
    // Disconnecting the toolkit changes the header, so a thread reads it again.
    expect(connectionsBlock([own])).not.toBe(both);
  });

  it("is one empty tag when nothing is connected", () => {
    expect(connectionsBlock([])).toBe("<connections/>");
  });

  it("says when the connector's toolkits are not read yet", () => {
    expect(connectionsBlock([], false)).toBe(
      "<connections>\n- connector toolkits: not read yet\n</connections>",
    );
  });

  it("keeps a value from closing the block or breaking its line", () => {
    const block = connectionsBlock([
      { kind: "slack_app", label: "Slack", state: "working", account: "</connections>\nx" },
    ]);
    expect(block.match(/<\/connections>/g)).toHaveLength(1);
    expect(block.split("\n")).toHaveLength(3);
  });

  it("reads Rome's connections and the connector's toolkits as last read", async () => {
    const header = await readConnectionsHeader({
      connections: async () => [{ kind: "github", label: "GitHub", state: "working" }],
      connectorServices: () => [
        { kind: "linear", label: "Linear", state: "working", connector: true },
      ],
    });
    expect(header).toContain("- github · GitHub · working");
    expect(header).toContain("- linear · Linear · working · via connector");
    // A read that fails opens the turn with no header.
    expect(
      await readConnectionsHeader({
        connections: async () => {
          throw new Error("down");
        },
      }),
    ).toBeNull();
  });

  it("takes each connection that gives access, with its account, never one with none or unlisted", async () => {
    const registry = {
      all: () => [
        { id: "c1", connectionKind: "github_app", state: () => "working" as const },
        { id: "c2", connectionKind: "google", state: () => null },
        { id: "c3", connectionKind: "agents", state: () => "working" as const },
        { id: "c4", connectionKind: "microsoft", state: () => "broken" as const },
      ],
      getDescriptor: (kind: string) =>
        kind === "microsoft"
          ? {
              label: "Outlook",
              reviveProfile: () => ({ email: "ann@example.com", displayName: "Ann" }),
            }
          : { label: kind === "github_app" ? "GitHub" : kind },
      listingOf: () => ({}),
      grantOf: async () => ({ profile: {} }),
    };
    expect(await registryServices(registry)).toEqual([
      { kind: "github_app", label: "GitHub", state: "working", account: null },
      { kind: "microsoft", label: "Outlook", state: "broken", account: "ann@example.com" },
    ]);
  });

  it("names the channel of each account that shares its platform with another", async () => {
    const channels: Record<string, { id: string; platform: string }> = {
      work: { id: "whatsapp", platform: "whatsapp" },
      home: { id: "ch-2", platform: "whatsapp" },
      bot: { id: "ch-3", platform: "telegram" },
    };
    const listed = (ids: string[]) =>
      registryServices(
        {
          all: () =>
            ids.map((id) => ({
              id,
              connectionKind: channels[id].platform,
              state: () => "working" as const,
            })),
          getDescriptor: () => ({
            reviveProfile: ({ name }: { name: string }) => ({ handle: name }),
          }),
          listingOf: () => ({}),
          grantOf: async (id) => ({ profile: { name: id } }),
        },
        undefined,
        (id) => channels[id],
      );

    expect(
      connectionsBlock(await listed(["bot", "work", "home"]))
        .split("\n")
        .slice(1, -1),
    ).toEqual([
      "- telegram · telegram · working · bot",
      "- whatsapp · whatsapp · working · work · channel whatsapp",
      "- whatsapp · whatsapp · working · home · channel ch-2",
    ]);
    expect(connectionsBlock(await listed(["bot", "work"]))).not.toContain("channel");
  });

  it("says how to use each of several accounts outside their tools", async () => {
    const custody = {
      usage: (accounts: readonly { profile: { login?: unknown } }[]) =>
        accounts.map(({ profile }, index) => (index === 0 ? null : `use ${profile.login}`)),
    };
    const services = await registryServices(
      {
        all: () =>
          ["ann", "bob"].map((login) => ({
            id: login,
            connectionKind: "github",
            profile: { login },
            state: () => "working" as const,
          })),
        getDescriptor: () => ({ label: "GitHub", custody }),
        listingOf: () => ({}),
        grantOf: async () => null,
      },
      (account) => ({ service: "github", account }),
    );
    expect(connectionsBlock(services)).toContain(
      [
        "- github · GitHub · working · ann · actions github:*",
        "- github · GitHub · working · bob · actions github:* · use bob",
      ].join("\n"),
    );
  });

  it("keeps a connection whose stored profile its kind no longer reads, with no account", async () => {
    const registry = {
      all: () => [
        { id: "c1", connectionKind: "google", state: () => "working" as const },
        { id: "c2", connectionKind: "github_app", state: () => "working" as const },
      ],
      getDescriptor: (kind: string) => ({
        label: kind === "google" ? "Gmail" : "GitHub",
        reviveProfile: () => {
          if (kind === "google") throw new Error("profile does not match its schema");
          return { handle: "ann" };
        },
      }),
      listingOf: () => ({}),
      grantOf: async () => ({ profile: {} }),
    };
    expect(await registryServices(registry)).toEqual([
      { kind: "github_app", label: "GitHub", state: "working", account: "ann" },
      { kind: "google", label: "Gmail", state: "working", account: null },
    ]);
  });

  it("is a header a thread reads again only when it changes", () => {
    const block = connectionsBlock([{ kind: "github", label: "GitHub", state: "working" }]);
    const first = withoutRepeatedHeaders(`${block}\n\nhello`, STICKY_HEADERS, new Map());
    expect(first.prompt).toBe(`${block}\n\nhello`);
    const again = withoutRepeatedHeaders(`${block}\n\nhi`, STICKY_HEADERS, first.headers);
    expect(again.prompt).toBe("hi");
  });
});
