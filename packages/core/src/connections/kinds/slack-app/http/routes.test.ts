import { describe, expect, it } from "@rstest/core";
import { SlackRefused, SlackUnreachable } from "../errors.js";
import { slackAppTeam } from "../index.js";
import { slackAppRoutes } from "./routes.js";
import { Effect } from "effect";

const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };
const JSON_BODY = { ...SAME_ORIGIN, "content-type": "application/json" };

type Deps = Parameters<typeof slackAppRoutes>[0];

function slackDeps(unlinked: string[] = []): Deps {
  return {
    cloud: {
      workspaces: () =>
        Effect.succeed([
          { teamId: "T1", teamName: "Lab", botUserId: "UB", boundAt: 1, installationId: "inst-1" },
          { teamId: "T2", teamName: "Old", botUserId: "UB", boundAt: 1 },
        ]),
      accountLinkUrl: ({ personId, teamId, byAccountId }) =>
        Effect.succeed(
          `https://slack.com/openid/connect/authorize?person=${personId}&team=${teamId}&by=${byAccountId ?? ""}`,
        ),
    },
    connected: async () =>
      new Map([
        ["T1", "T1/UB"],
        ["T2", "T2/UB"],
      ]),
    isTrusted: async (installationId) => installationId === "inst-1",
    requester: async () => "acct-member",
    person: async () => "person-1",
    accounts: {
      of: async (personId, teamId) =>
        personId === "person-1" && teamId === "T1"
          ? { userId: "U1", name: "Mei", avatarUrl: null }
          : null,
      teamNames: async () => ({
        "lin@example.test": { userId: "U2", name: "Lin", avatarUrl: null },
      }),
      guardian: async () => null,
      unlinked: async (personId, teamId) => {
        unlinked.push(`${personId} ${teamId}`);
        return true;
      },
    },
  };
}

function app(deps: Partial<Deps> = {}) {
  const unlinked: string[] = [];
  const routes = slackAppRoutes({ ...slackDeps(unlinked), ...deps });
  return { routes, unlinked };
}

const linkRequest = (body: unknown, headers: Record<string, string> = JSON_BODY) => ({
  method: "POST",
  headers,
  body: JSON.stringify(body),
});

describe("the dashboard's routes for Slack accounts in Settings → Team", () => {
  it("lists each workspace with its account, its installation, the signed-in person's account and the team's", async () => {
    const response = await app().routes.request("/connections/slack-app/team");
    expect(await response.json()).toEqual({
      workspaces: [
        {
          teamId: "T1",
          teamName: "Lab",
          accountId: "T1/UB",
          installationId: "inst-1",
          trusted: true,
          you: { userId: "U1", name: "Mei", avatarUrl: null },
          guardian: null,
          members: { "lin@example.test": { userId: "U2", name: "Lin", avatarUrl: null } },
        },
        {
          // Rome Cloud named no installation, so nobody can have trusted it.
          teamId: "T2",
          teamName: "Old",
          accountId: "T2/UB",
          installationId: null,
          trusted: false,
          you: null,
          guardian: null,
          members: { "lin@example.test": { userId: "U2", name: "Lin", avatarUrl: null } },
        },
      ],
    });
  });

  it("leaves out a workspace Rome Cloud holds that has no connection here", async () => {
    const connected = async () => new Map([["T2", "T2/UB"]]);
    const { routes } = app({ connected });
    const team = await routes.request("/connections/slack-app/team");
    expect(await team.json()).toMatchObject({ workspaces: [{ teamId: "T2" }] });
    const link = await routes.request(
      "/connections/slack-app/account-link",
      linkRequest({ teamId: "T1" }),
    );
    expect(link.status).toBe(400);
    expect(await slackAppTeam({ ...slackDeps(), connected }).installations?.()).toEqual([]);
  });

  it("lists no workspace while Slack is off or Rome Cloud cannot say", async () => {
    const off = await app({ connected: async () => new Map() }).routes.request(
      "/connections/slack-app/team",
    );
    expect(await off.json()).toEqual({ workspaces: [] });
    const down = await app({
      cloud: {
        workspaces: () => Effect.fail(new SlackUnreachable({ message: "down", cause: null })),
        accountLinkUrl: () => Effect.succeed(""),
      },
    }).routes.request("/connections/slack-app/team");
    expect(await down.json()).toEqual({ workspaces: [] });
  });

  it("gives the signed-in person the link for their own account in the workspace", async () => {
    const response = await app().routes.request(
      "/connections/slack-app/account-link",
      linkRequest({ teamId: "T1" }),
    );
    expect(await response.json()).toEqual({
      url: "https://slack.com/openid/connect/authorize?person=person-1&team=T1&by=acct-member",
    });
  });

  it("refuses a link across sites, for nobody, and for no workspace", async () => {
    const { routes } = app();
    const crossSite = await routes.request(
      "/connections/slack-app/account-link",
      linkRequest({ teamId: "T1" }, { "sec-fetch-site": "cross-site" }),
    );
    expect(crossSite.status).toBe(403);
    const nobody = await app({ person: async () => null }).routes.request(
      "/connections/slack-app/account-link",
      linkRequest({ teamId: "T1" }),
    );
    expect(nobody.status).toBe(403);
    const noWorkspace = await routes.request(
      "/connections/slack-app/account-link",
      linkRequest({ teamId: "../x" }),
    );
    expect(noWorkspace.status).toBe(400);
  });

  it("passes on Rome Cloud's refusal in its own words", async () => {
    const response = await app({
      cloud: {
        workspaces: () => Effect.succeed([]),
        accountLinkUrl: () =>
          Effect.fail(
            new SlackRefused({
              code: "slack_unavailable",
              message: "Slack is unavailable right now.",
            }),
          ),
      },
    }).routes.request("/connections/slack-app/account-link", linkRequest({ teamId: "T1" }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: "Slack is unavailable right now.",
      code: "slack_unavailable",
    });
  });

  it("disconnects only the signed-in person's own account", async () => {
    const { routes, unlinked } = app();
    const response = await routes.request("/connections/slack-app/account/T1", {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(await response.json()).toEqual({ removed: true });
    expect(unlinked).toEqual(["person-1 T1"]);
    const crossSite = await routes.request("/connections/slack-app/account/T1", {
      method: "DELETE",
    });
    expect(crossSite.status).toBe(403);
  });

  it("names the installations Rome is in, with their places, while Slack is on, skipping any Rome Cloud did not name", async () => {
    expect(await slackAppTeam(slackDeps()).installations?.()).toEqual([
      { id: "inst-1", name: "Lab" },
    ]);
    const off = slackAppTeam({ ...slackDeps(), connected: async () => new Map() });
    expect(await off.installations?.()).toEqual([]);
  });

  // The trust route tells "Rome is not in it" from "Rome Cloud can't say" only
  // while this rejects.
  it("fails to name the installations when Rome Cloud cannot say", async () => {
    const deps = slackDeps();
    const down = slackAppTeam({
      ...deps,
      cloud: {
        ...deps.cloud,
        workspaces: () =>
          Effect.fail(new SlackUnreachable({ message: "Rome Cloud is down", cause: null })),
      },
    });
    await expect(down.installations?.()).rejects.toThrow("Rome Cloud is down");
  });
});
