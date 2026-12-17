// @rstest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, rs } from "@rstest/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "@/i18n";
import { DiscordPanel } from "@/components/team-discord";
import { PlatformPanels } from "@/components/team-platforms";
import {
  type SlackAccountSeen,
  SlackPanels,
  type TeamSlack,
  type TeamSlackWorkspace,
} from "@/components/team-slack";

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  rs.restoreAllMocks();
});

function answering(handlers: Record<string, () => Response>) {
  const calls: Array<{ key: string; body: unknown }> = [];
  rs.spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    calls.push({ key, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    const handler = handlers[key];
    return handler ? handler() : new Response(null, { status: 404 });
  }) as typeof fetch);
  return calls;
}

const lab: TeamSlackWorkspace = {
  teamId: "T1",
  teamName: "Lab",
  accountId: "T1/UB",
  installationId: null,
  trusted: false,
  you: null,
  guardian: null,
  members: {},
};
const mei: SlackAccountSeen = { userId: "U1", name: "Mei", avatarUrl: null };

function panels(
  slack: TeamSlack | undefined,
  mine: boolean,
  accountIn: (workspace: TeamSlackWorkspace) => SlackAccountSeen | undefined = () => undefined,
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SlackPanels slack={slack} mine={mine} accountIn={accountIn} />
    </QueryClientProvider>,
  );
}

describe("the Slack panels under each person's line on Settings → Team", () => {
  it("shows nothing while no workspace is connected to this Rome", () => {
    expect(panels({ workspaces: [] }, true).container.textContent).toBe("");
    cleanup();
    expect(panels(undefined, true).container.textContent).toBe("");
  });

  it("only shows someone else's account, with nothing to press", () => {
    panels({ workspaces: [lab] }, false, () => ({ ...mei, name: "Partner" }));
    expect(screen.getByText("Partner")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    cleanup();
    panels({ workspaces: [lab] }, false);
    expect(screen.getByText("Not connected")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("connects the person's own account on Slack's page, for that workspace, in a tab opened during the click", async () => {
    const calls = answering({
      "POST /api/connections/slack-app/account-link": () =>
        Response.json({ url: "https://slack.com/openid/connect/authorize?team=T1" }),
    });
    const tab = { opener: {}, location: { href: "" }, close: rs.fn() };
    rs.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    panels({ workspaces: [lab] }, true);
    fireEvent.click(screen.getByRole("button", { name: "Connect Slack" }));
    await waitFor(() =>
      expect(tab.location.href).toBe("https://slack.com/openid/connect/authorize?team=T1"),
    );
    expect(tab.opener).toBeNull();
    expect(calls).toEqual([
      { key: "POST /api/connections/slack-app/account-link", body: { teamId: "T1" } },
    ]);
  });

  it("closes the tab and says why when there is no link", async () => {
    answering({
      "POST /api/connections/slack-app/account-link": () =>
        Response.json({ error: "Slack is unavailable right now." }, { status: 502 }),
    });
    const tab = { opener: {}, location: { href: "" }, close: rs.fn() };
    rs.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    panels({ workspaces: [lab] }, true);
    fireEvent.click(screen.getByRole("button", { name: "Connect Slack" }));
    await waitFor(() => expect(tab.close).toHaveBeenCalled());
    expect(tab.location.href).toBe("");
  });

  it("disconnects the person's own account in that workspace", async () => {
    const calls = answering({
      "DELETE /api/connections/slack-app/account/T1": () => Response.json({ removed: true }),
    });
    panels({ workspaces: [{ ...lab, you: mei }] }, true);
    expect(screen.getByText("Mei")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect your account" }));
    // It asks first, and nothing goes before the answer.
    const dialog = await screen.findByRole("dialog", { name: "Disconnect your Slack account?" });
    expect(calls.map((call) => call.key)).not.toContain(
      "DELETE /api/connections/slack-app/account/T1",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(calls.map((call) => call.key)).toContain(
        "DELETE /api/connections/slack-app/account/T1",
      ),
    );
  });

  it("names each workspace when this Rome is in several", () => {
    panels(
      {
        workspaces: [
          { ...lab, you: mei },
          { ...lab, teamId: "T2", teamName: "Hikes" },
        ],
      },
      true,
    );
    expect(screen.getByText("Mei · Lab")).toBeTruthy();
    expect(screen.getByText("Not connected · Hikes")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect Slack in Hikes" })).toBeTruthy();
  });

  it("names the workspace each Disconnect removes when this Rome is in several", () => {
    panels(
      {
        workspaces: [
          { ...lab, you: mei },
          { ...lab, teamId: "T2", teamName: "Hikes", you: mei },
        ],
      },
      true,
    );
    expect(screen.getByRole("button", { name: "Disconnect your account in Lab" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect your account in Hikes" })).toBeTruthy();
  });

  it("shows beside the Discord panel, and by itself while Rome's Discord bot is off", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <PlatformPanels mine>
          <DiscordPanel
            discord={{ on: false, you: null, directHere: null, guardian: null, members: {} }}
            mine
          />
          <SlackPanels slack={{ workspaces: [lab] }} mine accountIn={() => undefined} />
        </PlatformPanels>
      </QueryClientProvider>,
    );
    expect(screen.getByRole("button", { name: "Connect Slack" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect Discord" })).toBeNull();
    expect(screen.getByRole("button", { name: /Connect more platforms/ })).toBeTruthy();
  });
});
