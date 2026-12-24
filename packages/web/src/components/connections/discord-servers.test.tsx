// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "@/i18n";
import { DiscordServers } from "@/components/connections/discord-servers";
import { connectionOf, renderService } from "@/test/service-page";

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

const section = () => render(<DiscordServers />);

/** The row of the server named `name`. */
const rowOf = (name: string) => screen.findByRole("group", { name });

describe("the servers Rome's Discord bot was added to", () => {
  it("lists each server in the account's card, with Add to server", async () => {
    answering({ "GET /api/connections/discord-app/servers": () => Response.json(LISTED) });
    renderService("discord_app", [connectionOf("discord_app")]);
    const row = await rowOf("Ray's Lab");
    expect(within(row).getByRole("button", { name: "Remove Ray's Lab" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add to server" })).toBeTruthy();
  });

  it("asks for no servers while the connection is broken", () => {
    const calls = answering({});
    renderService("discord_app", [connectionOf("discord_app", { state: "broken" })]);
    expect(screen.getByRole("button", { name: "Reconnect Discord" })).toBeTruthy();
    expect(screen.queryByText("Servers")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("disconnects only once the guardian confirms that the bot leaves every server", async () => {
    const calls = answering({
      "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
      "DELETE /api/connections/conn-1": () => Response.json({}),
    });
    renderService("discord_app", [connectionOf("discord_app")]);
    await rowOf("Ray's Lab");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Discord" }));
    const dialog = await screen.findByRole("dialog", { name: "Disconnect Discord?" });
    expect(within(dialog).getByText(/leaves all of its Discord servers/)).toBeTruthy();
    expect(calls).not.toContain("DELETE /api/connections/conn-1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(calls).toContain("DELETE /api/connections/conn-1"));
  });

  it("removes a server once the guardian confirms, and reads the list again", async () => {
    const calls = answering({
      "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
      "DELETE /api/connections/discord-app/servers/5": () =>
        Response.json({ removed: true, left: true }),
    });
    section();
    fireEvent.click(
      within(await rowOf("Ray's Lab")).getByRole("button", { name: "Remove Ray's Lab" }),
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

  it("says what adding a server is for when there is none", async () => {
    answering({
      "GET /api/connections/discord-app/servers": () => Response.json({ servers: [], users: [] }),
    });
    section();
    expect(await screen.findByText(/Add Rome to a server to @mention it/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add to server" })).toBeTruthy();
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
