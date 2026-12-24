// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import i18n from "@/i18n";
import { connectionOf, renderService } from "@/test/service-page";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

const ACCOUNT = { platform: "discord", id: "bot-1" };
const discord = (state: "working" | "broken" = "working") =>
  connectionOf("discord_app", { state, link: "own_account", agent: "main", account: ACCOUNT });

const place = (id: string, name: string | null, listening = true) => ({
  account: ACCOUNT,
  id,
  name,
  listening,
});
const DIRECT = place("direct", "Direct messages");
const SPACES = { spaces: [place("5", "Ray's Lab"), DIRECT], complete: true };
const LISTED = {
  servers: [{ serverId: "5", serverName: "Ray's Lab", installationId: null, trusted: false }],
};
const READS = {
  "GET /api/spaces": () => Response.json(SPACES),
  "GET /api/connections/discord-app/servers": () => Response.json(LISTED),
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

const openLab = async () =>
  fireEvent.click(await screen.findByRole("button", { name: /^Ray's Lab/ }));

describe("the servers Rome's Discord bot was added to", () => {
  it("disconnects only once the guardian confirms that the bot leaves every server", async () => {
    const calls = answering({
      ...READS,
      "DELETE /api/connections/conn-1": () => Response.json({}),
    });
    renderService("discord_app", [discord()]);
    fireEvent.click(screen.getByRole("button", { name: "Disconnect Discord" }));
    const dialog = await screen.findByRole("dialog", { name: "Disconnect Discord?" });
    expect(within(dialog).getByText(/leaves all of its Discord servers/)).toBeTruthy();
    expect(calls).not.toContain("DELETE /api/connections/conn-1");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(calls).toContain("DELETE /api/connections/conn-1"));
  });

  it("leaves a server from its page once the guardian confirms, then steps back to the list", async () => {
    let left = false;
    const calls = answering({
      "GET /api/spaces": () => Response.json(left ? { spaces: [DIRECT], complete: true } : SPACES),
      "GET /api/connections/discord-app/servers": () =>
        Response.json(left ? { servers: [] } : LISTED),
      "DELETE /api/connections/discord-app/servers/5": () => {
        left = true;
        return Response.json({ removed: true, left: true });
      },
    });
    renderService("discord_app", [discord()]);
    await openLab();
    fireEvent.click(await screen.findByRole("button", { name: "Remove Rome from server" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove Rome from Ray's Lab?" });
    expect(calls).not.toContain("DELETE /api/connections/discord-app/servers/5");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));

    expect(await screen.findByText(/Add Rome to a server to @mention it/)).toBeTruthy();
    expect(screen.queryByText("Ray's Lab")).toBeNull();
    expect(screen.getByRole("dialog", { name: "Discord" })).toBeTruthy();
  });

  it("offers neither leaving nor trust for direct messages", async () => {
    const calls = answering(READS);
    renderService("discord_app", [discord()]);
    fireEvent.click(await screen.findByRole("button", { name: /^Direct messages/ }));
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
    expect(calls).not.toContain("GET /api/connections/discord-app/servers");
  });

  it("opens Discord's page for Add to server in a new tab", async () => {
    answering({
      ...READS,
      "POST /api/connections/discord-app/install-link": () =>
        Response.json({ url: "https://discord.com/oauth2/authorize?x=1" }),
    });
    const tab = { opener: {}, location: { href: "" }, close: rs.fn() };
    rs.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    renderService("discord_app", [discord()]);
    fireEvent.click(await screen.findByRole("button", { name: "Add to server" }));
    await waitFor(() => expect(tab.location.href).toBe("https://discord.com/oauth2/authorize?x=1"));
    expect(tab.opener).toBeNull();
  });

  it("hands Add to server to the system browser in the Mac app", async () => {
    window.rome = {};
    answering({
      ...READS,
      "POST /api/connections/discord-app/install-link": () =>
        Response.json({ url: "https://discord.com/oauth2/authorize?x=2" }),
    });
    const open = rs.spyOn(window, "open").mockReturnValue(null);
    renderService("discord_app", [discord()]);
    fireEvent.click(await screen.findByRole("button", { name: "Add to server" }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledWith("https://discord.com/oauth2/authorize?x=2"),
    );
    expect(open).not.toHaveBeenCalledWith("", "_blank");
    delete window.rome;
  });

  it("lists a server added on Discord's page on coming back from it", async () => {
    let added = false;
    answering({
      ...READS,
      "GET /api/spaces": () => Response.json(added ? SPACES : { spaces: [DIRECT], complete: true }),
      "POST /api/connections/discord-app/install-link": () =>
        Response.json({ url: "https://discord.com/oauth2/authorize?x=3" }),
    });
    const tab = { opener: {}, location: { href: "" }, close: rs.fn() };
    rs.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    renderService("discord_app", [discord()]);
    fireEvent.click(await screen.findByRole("button", { name: "Add to server" }));
    await waitFor(() => expect(tab.location.href).toContain("x=3"));
    added = true;
    fireEvent.focus(window);
    expect(await screen.findByText("Ray's Lab")).toBeTruthy();
  });
});
