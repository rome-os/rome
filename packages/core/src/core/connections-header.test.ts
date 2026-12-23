import { describe, expect, it } from "@rstest/core";
import { withoutRepeatedHeaders } from "../agent/index.js";
import { connectionsBlock, readConnectionsHeader, registryServices } from "./connections-header.js";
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

  it("names the actions of an account that has tools of its own", () => {
    expect(
      connectionsBlock([
        {
          kind: "shopify",
          label: "Shopify",
          state: "working",
          account: "acme.myshopify.com",
          prefix: "shopify",
        },
      ]),
    ).toContain("- shopify · Shopify · working · acme.myshopify.com · actions shopify:*");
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
        kind === "agents"
          ? { unlisted: true }
          : kind === "microsoft"
            ? {
                label: "Outlook",
                reviveProfile: () => ({ email: "ann@example.com", displayName: "Ann" }),
              }
            : { label: kind === "github_app" ? "GitHub" : kind },
      grantOf: async () => ({ profile: {} }),
    };
    expect(await registryServices(registry)).toEqual([
      { kind: "github_app", label: "GitHub", state: "working", account: null },
      { kind: "microsoft", label: "Outlook", state: "broken", account: "ann@example.com" },
    ]);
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
