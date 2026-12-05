// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "@/i18n";
import { type DiscordAccountSeen, DiscordPanel, type TeamDiscord } from "@/components/team-discord";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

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

function line(
  discord: TeamDiscord | undefined,
  mine: boolean,
  account?: DiscordAccountSeen,
  alone = false,
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DiscordPanel discord={discord} mine={mine} account={account} alone={alone} />
    </QueryClientProvider>,
  );
}

const base: TeamDiscord = {
  on: true,
  you: null,
  directHere: null,
  guardian: null,
  members: {},
};

describe("the Discord panel under each person's line on Settings → Team", () => {
  it("shows nothing while Rome's Discord bot is off", () => {
    const { container } = line({ ...base, on: false }, true);
    expect(container.textContent).toBe("");
  });

  it("only shows someone else's account, avatar and name, with nothing to press", () => {
    const { container } = line(base, false, {
      userId: "8",
      name: "Partner",
      avatarUrl: "https://cdn.discordapp.com/avatars/8/h.png",
    });
    expect(screen.getByText("Partner")).toBeTruthy();
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "https://cdn.discordapp.com/avatars/8/h.png",
    );
    expect(screen.queryByRole("button")).toBeNull();
    cleanup();
    line(base, false);
    expect(screen.getByText("Not connected")).toBeTruthy();
    // No "Connect more platforms" either: nobody connects for someone else.
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("connects the person's own account on Discord's page, in a tab opened during the click", async () => {
    const calls = answering({
      "POST /api/connections/discord-app/account-link": () =>
        Response.json({ url: "https://discord.com/oauth2/authorize?scope=identify" }),
    });
    const tab = { opener: {}, location: { href: "" }, close: rs.fn() };
    rs.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    line(base, true);
    expect(screen.getByText("Not connected")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Connect Discord" }));
    await waitFor(() =>
      expect(tab.location.href).toBe("https://discord.com/oauth2/authorize?scope=identify"),
    );
    expect(tab.opener).toBeNull();
    expect(calls).toEqual(["POST /api/connections/discord-app/account-link"]);
  });

  it("names the person's own account, with Disconnect, and Use this Rome when DMs go elsewhere", () => {
    line({ ...base, you: { userId: "7", name: "Mei", avatarUrl: null }, directHere: true }, true);
    expect(screen.getByText("Mei")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect your account" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use this Rome" })).toBeNull();
    cleanup();
    line({ ...base, you: { userId: "7", name: "Mei", avatarUrl: null }, directHere: false }, true);
    expect(screen.getByText("Direct messages go to another Rome.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use this Rome" })).toBeTruthy();
  });

  it("disconnects the person's own account", async () => {
    const calls = answering({
      "DELETE /api/connections/discord-app/account": () => Response.json({ removed: true }),
      "GET /api/connections/discord-app/team": () => Response.json(base),
    });
    line({ ...base, you: { userId: "7", name: "Mei", avatarUrl: null }, directHere: true }, true);
    fireEvent.click(screen.getByRole("button", { name: "Disconnect your account" }));
    await waitFor(() => expect(calls).toContain("DELETE /api/connections/discord-app/account"));
  });

  it("offers more platforms beside the person's own panel, as coming soon", () => {
    const calls = answering({});
    line(base, true);
    const more = screen.getByRole("button", { name: /Connect more platforms/ });
    fireEvent.click(more);
    expect(calls).toEqual([]);
  });

  it("shows the person's own panel alone, with no more platforms beside it", () => {
    line(base, true, undefined, true);
    expect(screen.getByRole("button", { name: "Connect Discord" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Connect more platforms/ })).toBeNull();
  });
});
