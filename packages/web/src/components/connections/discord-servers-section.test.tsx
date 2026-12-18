// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "@/i18n";
import { CHANNEL_CONFIGS, ChannelConnectCard } from "@/components/channels/channel-connect-card";
import { SoleSlotScope } from "@/components/connection-slot-card";
import { DetailPane } from "@/components/connections/detail-pane";
import { DiscordServersSection } from "@/components/connections/discord-servers-section";
import type { TeamDiscord } from "@/components/team-discord";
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
  render(<DiscordServersSection onDisconnect={onDisconnect} disconnecting={false} />);

const TEAM: TeamDiscord = {
  on: true,
  you: null,
  directHere: null,
  guardian: null,
  members: {},
};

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

/** Opens the "…" menu of the tile named `name`. */
async function openMenuOf(name: string) {
  const tile = (await screen.findByText(name)).closest("[data-slot=card]") as HTMLElement;
  const trigger = within(tile).getByRole("button", { name: "More" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
  return screen.findByRole("menu");
}

describe("the servers Rome's Discord bot was added to", () => {
  it("names no account above the servers, then shows the person's own Discord account", async () => {
    answering({
      "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
      "GET /api/connections/discord-app/team": () => Response.json(TEAM),
    });
    officialApp("working", "Rome Assistant");

    expect(await screen.findByText("Ray's Lab")).toBeTruthy();
    expect(screen.queryByText("Official app")).toBeNull();
    expect(screen.queryByText("Rome Assistant")).toBeNull();
    expect(await screen.findByText("Your account")).toBeTruthy();
    expect(screen.getByText("Connect yours to message Rome directly.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect Discord" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Connect more platforms/ })).toBeNull();
  });

  it("drops the hint once the person's own account is connected", async () => {
    answering({
      "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
      "GET /api/connections/discord-app/team": () =>
        Response.json({ ...TEAM, you: { userId: "7", name: "Mei", avatarUrl: null } }),
    });
    officialApp("working", null);

    expect(await screen.findByText("Mei")).toBeTruthy();
    expect(screen.getByText("Your account")).toBeTruthy();
    expect(screen.queryByText("Connect yours to message Rome directly.")).toBeNull();
    expect(screen.getByRole("button", { name: "Disconnect your account" })).toBeTruthy();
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

  it("lists servers, with how to reach Rome under the heading", async () => {
    answering({
      "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
    });
    section();
    expect(await screen.findByText("Ray's Lab")).toBeTruthy();
    expect(screen.getByText("@Rome in a channel.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add to server" })).toBeTruthy();
  });

  it("removes a server from its menu and reads the list again", async () => {
    const calls = answering({
      "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
      "DELETE /api/connections/discord-app/servers/5": () =>
        Response.json({ removed: true, left: true }),
    });
    section();
    const menu = await openMenuOf("Ray's Lab");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Remove" }));
    // Removing asks first, and nothing goes before the answer.
    const dialog = await screen.findByRole("dialog", { name: "Remove Rome from Ray's Lab?" });
    expect(calls).not.toContain("DELETE /api/connections/discord-app/servers/5");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(calls.filter((call) => call.startsWith("GET")).length).toBeGreaterThan(1),
    );
    expect(calls).toContain("DELETE /api/connections/discord-app/servers/5");
  });

  it("disconnects Discord from the menu at the end of the pane's header", async () => {
    answering({
      "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
    });
    const onDisconnect = rs.fn();
    render(
      <DetailPane
        label="Discord"
        backLabel="Connections"
        onClose={() => {}}
        mark={null}
        status={null}
      >
        <DiscordServersSection onDisconnect={onDisconnect} disconnecting={false} />
      </DetailPane>,
    );
    await screen.findByText("Ray's Lab");
    const header = screen.getByRole("heading", { name: "Discord" }).parentElement
      ?.parentElement as HTMLElement;
    const trigger = within(header).getByRole("button", { name: "More" });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
    const menu = await screen.findByRole("menu");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Disconnect Discord" }));
    expect(onDisconnect).toHaveBeenCalledTimes(1);
  });

  it("says when the list cannot be read, with a way to try again", async () => {
    answering({
      "GET /api/connections/discord-app/servers": () => new Response(null, { status: 502 }),
    });
    section();
    expect(await screen.findByText("Couldn't load your servers.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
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
