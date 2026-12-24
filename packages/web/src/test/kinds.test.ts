import { describe, expect, it } from "@rstest/core";
import type { ApiConnection } from "@/lib/connections-api";
import { kindsOf } from "@/test/kinds";

function connection(kind: string, overrides: Partial<ApiConnection> = {}): ApiConnection {
  return {
    id: null,
    connectionKind: kind,
    kindLabel: kind,
    label: kind,
    state: null,
    status: null,
    grants: { user: "unauthorized" },
    display: { user: null },
    capabilities: {
      chat: { state: "unsupported" },
      act: { state: "unsupported" },
      watch: { state: "unsupported" },
    },
    connect: null,
    setups: {},
    channel: null,
    agent: null,
    link: null,
    ...overrides,
  } as ApiConnection;
}

const connected = (kind: string, id: string, overrides: Partial<ApiConnection> = {}) =>
  connection(kind, { id, state: "working", status: { state: "working" }, ...overrides });

describe("kindsOf, by core's rules", () => {
  it("offers GitHub for the whole account under Rome's GitHub App while neither is connected", () => {
    const kinds = kindsOf([connection("github_app"), connection("github")]);
    expect(kinds.map((kind) => [kind.kind, kind.name])).toEqual([["github_app", "GitHub"]]);
    expect(kinds[0]!.otherWays?.map((way) => [way.kind, way.name])).toEqual([
      ["github", "GitHub (whole account)"],
    ]);
  });

  it("keeps offering the other GitHub way once one is connected, and the tile named GitHub", () => {
    const kinds = kindsOf([connected("github_app", "a"), connection("github")]);
    expect(kinds.map((kind) => [kind.kind, kind.name])).toEqual([["github_app", "GitHub"]]);
    expect(kinds[0]!.otherWays?.map((way) => way.kind)).toEqual(["github"]);
  });

  it("offers another account only on a kind that takes several", () => {
    const [several, one] = kindsOf([
      connected("telegram", "t", { severalAccounts: true }),
      connected("whatsapp", "w", { severalAccounts: false }),
    ]);
    expect(several!.connect).toEqual({ start: "/api/connections/telegram/start" });
    expect(one!.connect).toBeNull();
  });

  it("leaves out a kind this Rome no longer offers, unless it has an account", () => {
    expect(kindsOf([connection("discord")], { closed: ["discord"] })).toEqual([]);
    const [discord] = kindsOf([connected("discord", "d")], { closed: ["discord"] });
    expect(discord!.connect).toBeNull();
  });
});
