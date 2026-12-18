// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "@/i18n";
import { CHANNEL_CONFIGS, ChannelConnectCard } from "@/components/channels/channel-connect-card";
import { SoleSlotScope } from "@/components/connection-slot-card";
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

const LISTED = {
  servers: [
    {
      serverId: "5",
      serverName: "Ray's Lab",
      serverIcon: "https://cdn.discordapp.com/icons/5/abc.png?size=96",
      createdAt: 1,
    },
  ],
  users: [{ userId: "700000000000000007", createdAt: 2, name: "Ray" }],
};

function answering(handlers: Record<string, () => Response>) {
  const calls: string[] = [];
  rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push(key);
    const handler = handlers[key];
    return handler ? handler() : new Response(null, { status: 404 });
  }) as typeof fetch);
  return calls;
}

const section = (onDisconnect = () => {}) =>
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
      intro={<p>What it lets the agent do</p>}
      onDisconnect={onDisconnect}
      disconnect={() => {}}
      disconnecting={false}
    />,
  );

/** The card of the server named `name`. */
async function cardOf(name: string) {
  return (await screen.findByText(name)).closest("[data-slot=card]") as HTMLElement;
}

/** Whether `first` comes before `then` on the page. */
const before = (first: Node, then: Node) =>
  (first.compareDocumentPosition(then) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

function officialApp(state: ConnectionSlot["state"], identity: string | null) {
  const slot: ConnectionSlot = {
    key: "bot",
    connectionId: "discord-app-1",
    grant: "bot",
    state,
    status: statusOfState(state),
    identity,
    display: null,
    activeSetupCid: null,
    link: null,
    about: { lines: ["Answer your @mentions in your servers"] },
  };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SoleSlotScope>
        <ChannelConnectCard
          config={CHANNEL_CONFIGS.discord_app}
          slot={slot}
          role="primary"
          onRefresh={() => {}}
        />
      </SoleSlotScope>
    </QueryClientProvider>,
  );
}

describe("the servers Rome's Discord bot was added to", () => {
  it("draws one card per server and Add to server, then what it lets the agent do, and no Disconnect Discord", async () => {
    const calls = answering({
      "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
    });
    officialApp("working", "Rome Assistant");

    const card = await cardOf("Ray's Lab");
    expect(within(card).getByRole("button", { name: "Remove Ray's Lab" })).toBeTruthy();
    // No card for the bot itself: each server is one.
    expect(screen.queryByText("Rome Assistant")).toBeNull();
    const add = screen.getByRole("button", { name: "Add to server" });
    const intro = screen.getByText("This connection lets your agent");
    expect(before(card, add)).toBe(true);
    expect(before(add, intro)).toBe(true);
    // With a server left, nothing on the page ends the whole connection.
    expect(screen.queryByRole("button", { name: "Disconnect Discord" })).toBeNull();
    expect(screen.queryByText("Your account")).toBeNull();
    expect(calls).not.toContain("GET /api/connections/discord-app/team");
  });

  it("shows both actions when the connection is broken", () => {
    const calls = answering({});
    officialApp("broken", null);

    const summary = screen.getByText("Rome").closest("[data-slot=card]");
    expect(summary?.classList.contains("max-w-md")).toBe(true);
    expect(summary?.contains(screen.getByText("Rome"))).toBe(true);
    expect(summary?.contains(screen.getByRole("button", { name: "Reconnect" }))).toBe(true);
    expect(summary?.contains(screen.getByRole("button", { name: "Disconnect" }))).toBe(true);
    expect(calls).not.toContain("GET /api/connections/discord-app/servers");
  });

  it("removes a server once the guardian confirms, and reads the list again", async () => {
    const calls = answering({
      "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
      "DELETE /api/connections/discord-app/servers/5": () =>
        Response.json({ removed: true, left: true }),
    });
    section();
    fireEvent.click(
      within(await cardOf("Ray's Lab")).getByRole("button", { name: "Remove Ray's Lab" }),
    );
    expect(calls).not.toContain("DELETE /api/connections/discord-app/servers/5");
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Remove Rome from Ray's Lab?")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(calls.filter((call) => call.startsWith("GET")).length).toBeGreaterThan(1),
    );
    expect(calls).toContain("DELETE /api/connections/discord-app/servers/5");
  });

  it("keeps the connection with no server left, offering Add to server and Disconnect Discord", async () => {
    answering({
      "GET /api/connections/discord-app/servers": () => Response.json({ servers: [], users: [] }),
    });
    const onDisconnect = rs.fn();
    section(onDisconnect);
    expect(await screen.findByText(/Add Rome to a server to @mention it/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add to server" })).toBeTruthy();
    expect(onDisconnect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Discord" }));
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it("says when the list cannot be read, with a way to try again", async () => {
    answering({
      "GET /api/connections/discord-app/servers": () => new Response(null, { status: 502 }),
    });
    section();
    expect(await screen.findByText("Couldn't load your servers.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    // With the servers unknown, the connection can still end.
    expect(screen.getByRole("button", { name: "Disconnect Discord" })).toBeTruthy();
  });

  it("offers Disconnect Discord once removing a server failed", async () => {
    answering({
      "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
      "DELETE /api/connections/discord-app/servers/5": () => new Response(null, { status: 502 }),
    });
    section();
    fireEvent.click(
      within(await cardOf("Ray's Lab")).getByRole("button", { name: "Remove Ray's Lab" }),
    );
    expect(screen.queryByRole("button", { name: "Disconnect Discord" })).toBeNull();
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }),
    );
    expect(await screen.findByText("Couldn't remove Ray's Lab. Try again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect Discord" })).toBeTruthy();
  });

  it("hides Disconnect Discord again once a Remove that failed goes through", async () => {
    let refuse = true;
    const servers = () =>
      Response.json({
        servers: [
          ...LISTED.servers,
          { serverId: "6", serverName: "Weekend Hikes", serverIcon: null, createdAt: 3 },
        ].filter((server) => refuse || server.serverId !== "5"),
        users: [],
      });
    answering({
      "GET /api/connections/discord-app/servers": servers,
      "DELETE /api/connections/discord-app/servers/5": () =>
        refuse ? new Response(null, { status: 502 }) : Response.json({ removed: true, left: true }),
    });
    section();
    const removeRaysLab = async () => {
      fireEvent.click(
        within(await cardOf("Ray's Lab")).getByRole("button", { name: "Remove Ray's Lab" }),
      );
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }),
      );
    };
    await removeRaysLab();
    expect(await screen.findByRole("button", { name: "Disconnect Discord" })).toBeTruthy();
    refuse = false;
    await removeRaysLab();
    await waitFor(() => expect(screen.queryByText("Ray's Lab")).toBeNull());
    expect(screen.getByText("Weekend Hikes")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disconnect Discord" })).toBeNull();
  });

  it("opens Discord's page for Add to server in a new tab", async () => {
    answering({
      "GET /api/connections/discord-app/servers": () => Response.json({ servers: [], users: [] }),
      "POST /api/connections/discord-app/install-link": () =>
        Response.json({ url: "https://discord.com/oauth2/authorize?x=1" }),
    });
    const tab = { opener: {}, location: { href: "" }, close: rs.fn() };
    rs.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    section();
    expect(await screen.findByText(/Add Rome to a server to @mention it/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add to server" }));
    await waitFor(() => expect(tab.location.href).toBe("https://discord.com/oauth2/authorize?x=1"));
    expect(tab.opener).toBeNull();
  });

  it("hands Add to server to the system browser in the Mac app", async () => {
    window.rome = {};
    answering({
      "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
      "POST /api/connections/discord-app/install-link": () =>
        Response.json({ url: "https://discord.com/oauth2/authorize?x=2" }),
    });
    const open = rs.spyOn(window, "open").mockReturnValue(null);
    section();
    fireEvent.click(await screen.findByRole("button", { name: "Add to server" }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith("https://discord.com/oauth2/authorize?x=2"),
    );
    expect(open).not.toHaveBeenCalledWith("", "_blank");
    delete window.rome;
  });

  it("reads the list again on coming back from Discord, and not on any other focus", async () => {
    const calls = answering({
      "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
      "POST /api/connections/discord-app/install-link": () =>
        Response.json({ url: "https://discord.com/oauth2/authorize?x=3" }),
    });
    const reads = () => calls.filter((call) => call.startsWith("GET")).length;
    // Long after any trip to Discord: a focus reads nothing.
    const now = rs.spyOn(Date, "now").mockReturnValue(Date.UTC(2100, 0, 1));
    section();
    await screen.findByText("Ray's Lab");
    fireEvent.focus(window);
    expect(reads()).toBe(1);
    now.mockRestore();
    // Back from Discord's page: the list is read again.
    const tab = { opener: {}, location: { href: "" }, close: rs.fn() };
    rs.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    fireEvent.click(screen.getByRole("button", { name: "Add to server" }));
    await waitFor(() => expect(tab.location.href).toContain("x=3"));
    fireEvent.focus(window);
    await waitFor(() => expect(reads()).toBe(2));
  });
});
