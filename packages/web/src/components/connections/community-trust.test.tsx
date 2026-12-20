// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "@/i18n";
import { CHANNEL_CONFIGS, ChannelConnectCard } from "@/components/channels/channel-connect-card";
import { CommunityTrustSwitch } from "@/components/connections/community-trust";
import { DiscordAppView } from "@/components/connections/discord-app-view";
import type { ConnectionSlot } from "@/lib/connection-cards";
import { statusOfState } from "@/test/connection-state";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

const TRUST_SERVER = "Everyone in this server can use Rome";
const TRUST_WORKSPACE = "Everyone in this workspace can use Rome";

/** Rome's API as far as trust goes: the installations someone trusts, the
 *  routes that change that, and `reads` for whatever lists them. */
function server(
  reads: Record<string, (trusted: Set<string>) => unknown>,
  refuse: string | null = null,
  hold: Promise<void> | null = null,
) {
  const trusted = new Set<string>();
  const calls: string[] = [];
  rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const method = init?.method ?? "GET";
    const url = String(input);
    calls.push(`${method} ${url}`);
    const read = reads[url];
    if (method === "GET" && read) return Response.json(read(trusted));
    const id = url.match(/^\/api\/access\/trusted-installations\/(.+)$/)?.[1];
    if (!id) return new Response(null, { status: 404 });
    if (hold) await hold;
    if (refuse) return Response.json({ error: refuse }, { status: 503 });
    if (method === "PUT") trusted.add(decodeURIComponent(id));
    if (method === "DELETE") trusted.delete(decodeURIComponent(id));
    return Response.json({ installationId: id, trusted: method === "PUT" });
  }) as typeof fetch);
  return { trusted, calls };
}

const discordServers = (trusted: Set<string>) => ({
  servers: [
    { serverId: "5", serverName: "Ray's Lab", serverIcon: null, installationId: "inst-5" },
    { serverId: "6", serverName: "Old Hikes", serverIcon: null, installationId: null },
  ].map((each) => ({
    ...each,
    trusted: each.installationId ? trusted.has(each.installationId) : false,
  })),
  users: [],
});

/** Rome's Discord page with its servers, as a working connection shows it. */
const renderServers = () =>
  render(
    <DiscordAppView
      slot={{
        key: "bot",
        connectionId: "discord-app-1",
        grant: "bot",
        state: "working",
        status: statusOfState("working"),
        identity: null,
        display: null,
        activeSetupCid: null,
        link: null,
      }}
      intro={null}
      disconnect={() => {}}
      disconnecting={false}
    />,
  );

const switchOf = async (name: string) => {
  const tile = (await screen.findByText(name)).closest("[data-slot=card]") as HTMLElement;
  return within(tile).queryByRole("switch", { name: TRUST_SERVER });
};

describe("the switch on each Discord server", () => {
  it("trusts the server and stops trusting it, showing what Rome read back", async () => {
    const { trusted, calls } = server({
      "/api/connections/discord-app/servers": discordServers,
    });
    renderServers();

    const toggle = (await switchOf("Ray's Lab"))!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    expect(trusted.has("inst-5")).toBe(true);

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    expect(trusted.has("inst-5")).toBe(false);
    expect(calls).toContain("PUT /api/access/trusted-installations/inst-5");
    expect(calls).toContain("DELETE /api/access/trusted-installations/inst-5");
  });

  it("keeps showing a trust Rome took when reading the servers again fails", async () => {
    let reads = 0;
    const { trusted } = server({
      "/api/connections/discord-app/servers": (each) => {
        reads += 1;
        if (reads > 1) throw new Error("Rome is unreachable");
        return discordServers(each);
      },
    });
    renderServers();

    const toggle = (await switchOf("Ray's Lab"))!;
    fireEvent.click(toggle);
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    expect(trusted.has("inst-5")).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("keeps showing the trust Rome took when a later change and read both fail", async () => {
    let reads = 0;
    let refuseNext = false;
    const { trusted } = server({
      "/api/connections/discord-app/servers": (each) => {
        reads += 1;
        if (reads > 1) throw new Error("Rome is unreachable");
        return discordServers(each);
      },
    });
    const fetchMock = rs.mocked(globalThis.fetch);
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((async (input, init) => {
      if (refuseNext && init?.method === "DELETE") throw new Error("Rome is unreachable");
      return answer(input, init);
    }) as typeof fetch);
    renderServers();

    const toggle = (await switchOf("Ray's Lab"))!;
    fireEvent.click(toggle);
    await waitFor(() => expect(reads).toBe(2));
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));

    refuseNext = true;
    fireEvent.click(toggle);
    await waitFor(() => expect(reads).toBe(3));
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    expect(trusted.has("inst-5")).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });

  it("holds the asked-for position and stays still until Rome answers", async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { trusted } = server(
      { "/api/connections/discord-app/servers": discordServers },
      null,
      held,
    );
    renderServers();

    const toggle = (await switchOf("Ray's Lab"))!;
    fireEvent.click(toggle);
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(true));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(trusted.size).toBe(0);

    answer();
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(trusted.has("inst-5")).toBe(true);
  });

  it("offers no switch on a server whose installation Rome Cloud did not name", async () => {
    server({ "/api/connections/discord-app/servers": discordServers });
    renderServers();

    expect(await switchOf("Old Hikes")).toBeNull();
  });

  it("goes back to what Rome read when the change is refused", async () => {
    const { trusted } = server(
      { "/api/connections/discord-app/servers": discordServers },
      "Rome can't tell which communities it is in right now. Try again later.",
    );
    renderServers();

    const toggle = (await switchOf("Ray's Lab"))!;
    fireEvent.click(toggle);
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(trusted.size).toBe(0);
  });
});

describe("the switch on a Slack connection's page", () => {
  const workspaces = (trusted: Set<string>) => ({
    workspaces: [
      { teamId: "T1", accountId: "T1/UB", installationId: "inst-T1" },
      { teamId: "T2", accountId: "T2/UB", installationId: "inst-T2" },
    ].map((each) => ({
      ...each,
      teamName: each.teamId,
      trusted: trusted.has(each.installationId),
      you: null,
      guardian: null,
      members: {},
    })),
  });

  function slackPage(accountId: string, state: "working" | "broken" = "working") {
    const slot: ConnectionSlot = {
      key: "bot",
      connectionId: "slack-app-1",
      grant: "bot",
      state,
      status: statusOfState(state),
      identity: "Rome (T2)",
      display: null,
      activeSetupCid: null,
      link: null,
      account: { platform: "slack", id: accountId },
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <ChannelConnectCard
          config={CHANNEL_CONFIGS.slack_app!}
          name="Slack"
          slot={slot}
          role="primary"
          onRefresh={() => {}}
        />
      </QueryClientProvider>,
    );
  }

  it("trusts the installation of the workspace the connection is in", async () => {
    const { trusted } = server({ "/api/connections/slack-app/team": workspaces });
    slackPage("T2/UB");

    const toggle = await screen.findByRole("switch", { name: TRUST_WORKSPACE });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect([...trusted]).toEqual(["inst-T2"]);
  });

  it("disconnects from the workspace's card, the workspace being the whole connection, once confirmed", async () => {
    const { calls } = server({ "/api/connections/slack-app/team": workspaces });
    slackPage("T2/UB");

    const card = (await screen.findByText("T2")).closest("[data-slot=card]") as HTMLElement;
    // Remove is for one server of a connection (Discord); this ends it all.
    expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "Disconnect T2" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Disconnect T2?")).toBeTruthy();
    expect(within(dialog).getByText(/its chats keep their history/)).toBeTruthy();
    expect(calls).not.toContain("DELETE /api/connections/slack-app-1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(calls).toContain("DELETE /api/connections/slack-app-1"));
  });

  it("offers no switch while no workspace Rome Cloud lists is the connection's", async () => {
    const { calls } = server({ "/api/connections/slack-app/team": workspaces });
    slackPage("T9/UB");

    await waitFor(() => expect(calls).toContain("GET /api/connections/slack-app/team"));
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("offers no switch on a broken connection", async () => {
    const { calls } = server({ "/api/connections/slack-app/team": workspaces });
    slackPage("T2/UB", "broken");

    await screen.findAllByRole("button");
    // A mounted switch would have asked for the workspaces by now.
    expect(calls).not.toContain("GET /api/connections/slack-app/team");
    expect(screen.queryByRole("switch")).toBeNull();
  });
});

describe("the switch after a trust Rome took", () => {
  it("shows the next read that succeeds, even when it reads what it read before", async () => {
    let reads = 0;
    const { trusted } = server({});
    // Trusting goes through, then reading the trust back fails.
    const failingRead = async () => {};
    const { rerender } = render(
      <CommunityTrustSwitch
        community="server"
        installationId="inst-5"
        trusted={false}
        readAt={reads}
        onChanged={failingRead}
      />,
    );
    const toggle = screen.getByRole("switch", { name: TRUST_SERVER });
    fireEvent.click(toggle);
    await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    expect(trusted.has("inst-5")).toBe(true);
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    // Someone else stops trusting it, and the next read succeeds.
    trusted.delete("inst-5");
    reads += 1;
    rerender(
      <CommunityTrustSwitch
        community="server"
        installationId="inst-5"
        trusted={false}
        readAt={reads}
        onChanged={failingRead}
      />,
    );
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
});
