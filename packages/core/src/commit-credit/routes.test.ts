import { describe, expect, it } from "@rstest/core";
import type { GitHubAccount } from "./github-accounts.js";
import { GitHubLinkRefused } from "./rome-cloud.js";
import { teamGitHubRoutes } from "./routes.js";

const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };
const OCTOCAT: GitHubAccount = { userId: "583231", login: "octocat", name: null, avatarUrl: null };

type Deps = Parameters<typeof teamGitHubRoutes>[0];

function setup(overrides: Partial<Deps> = {}) {
  const linked = new Map<string, GitHubAccount>();
  const declined = new Set<string>();
  const removed = new Set<string>();
  const asked: unknown[] = [];
  const deps: Deps = {
    cloud: {
      linkUrl: async (input) => {
        asked.push(input);
        return "https://github.com/login/oauth/authorize?state=s";
      },
      read: async (result) => {
        if (result === "for-lin") return { personId: "lin", ...OCTOCAT };
        if (result === "expired") throw new GitHubLinkRefused("expired", "too late", 400);
        return { personId: "mei", ...OCTOCAT };
      },
    },
    accounts: {
      of: async (personId) => linked.get(personId) ?? null,
      linked: async (personId, account) => {
        const holder = [...linked].find(([, held]) => held.userId === account.userId)?.[0];
        if (holder && holder !== personId) return "taken";
        linked.set(personId, account);
        return "added";
      },
      unlinked: async (personId) => linked.delete(personId),
    },
    choices: {
      declined: async (personId) => declined.has(personId),
      removed: async (personId) => removed.has(personId),
      decline: async (personId) => {
        declined.add(personId);
      },
      undecline: async (personId) => {
        declined.delete(personId);
      },
      markRemoved: async (personId) => {
        removed.add(personId);
      },
      linked: async (personId) => {
        declined.delete(personId);
        removed.delete(personId);
      },
      markAsked: async () => false,
    },
    member: async () => "mei",
    requester: async () => "acct-mei",
    origin: () => "https://lab.romeos.cc",
    ...overrides,
  };
  return { app: teamGitHubRoutes(deps), linked, declined, removed, asked };
}

const back = (response: Response) => response.headers.get("location");

describe("the GitHub row of Settings → Team", () => {
  it("shows an undecided member their row, and the guardian none", async () => {
    const { app } = setup();
    expect(await (await app.request("/team/github")).json()).toEqual({
      member: true,
      available: true,
      choice: "undecided",
      account: null,
    });
    const guardian = setup({ member: async () => null });
    expect(await (await guardian.app.request("/team/github")).json()).toEqual({ member: false });
  });

  it("asks Rome Cloud for GitHub's page for the member, back at this Rome", async () => {
    const { app, asked } = setup();
    const response = await app.request("/team/github/link", {
      method: "POST",
      headers: SAME_ORIGIN,
    });
    expect(await response.json()).toEqual({
      url: "https://github.com/login/oauth/authorize?state=s",
    });
    expect(asked).toEqual([
      { personId: "mei", byAccountId: "acct-mei", returnTo: "https://lab.romeos.cc" },
    ]);
  });

  it("refuses a link asked for cross-site, by no member, or with no address", async () => {
    expect((await setup().app.request("/team/github/link", { method: "POST" })).status).toBe(403);
    const nobody = setup({ member: async () => null });
    expect(
      (await nobody.app.request("/team/github/link", { method: "POST", headers: SAME_ORIGIN }))
        .status,
    ).toBe(403);
    const local = setup({ origin: () => null });
    expect(
      (await local.app.request("/team/github/link", { method: "POST", headers: SAME_ORIGIN }))
        .status,
    ).toBe(409);
  });

  it("records the account GitHub named for the member who came back, and forgets a no", async () => {
    const { app, linked, declined, removed } = setup();
    declined.add("mei");
    removed.add("mei");
    const response = await app.request("/team/github/return?result=for-mei");
    expect(response.status).toBe(303);
    expect(back(response)).toBe("/settings/team?github=linked");
    expect(linked.get("mei")).toEqual(OCTOCAT);
    expect(declined.has("mei")).toBe(false);
    expect(removed.has("mei")).toBe(false);
  });

  it("records nothing for a result started by someone else, or one Rome Cloud refused", async () => {
    const { app, linked } = setup();
    expect(back(await app.request("/team/github/return?result=for-lin"))).toBe(
      "/settings/team?github=wrong_person",
    );
    expect(back(await app.request("/team/github/return?result=expired"))).toBe(
      "/settings/team?github=failed",
    );
    expect(back(await app.request("/team/github/return"))).toBe("/settings/team?github=failed");
    expect(linked.size).toBe(0);
  });

  it("says when another person already showed that account", async () => {
    const { app, linked } = setup();
    linked.set("lin", OCTOCAT);
    expect(back(await app.request("/team/github/return?result=for-mei"))).toBe(
      "/settings/team?github=taken",
    );
  });

  it("records a removed account apart from a never, and asks nothing then", async () => {
    const { app, linked, declined } = setup();
    linked.set("mei", OCTOCAT);
    const unlink = () =>
      app.request("/team/github/unlink", { method: "POST", headers: SAME_ORIGIN });
    expect(await (await unlink()).json()).toEqual({
      available: true,
      choice: "removed",
      account: null,
    });
    expect(declined.has("mei")).toBe(false);
    // Nothing to remove marks nothing.
    const fresh = setup();
    await fresh.app.request("/team/github/unlink", { method: "POST", headers: SAME_ORIGIN });
    expect(fresh.removed.size).toBe(0);
    expect((await app.request("/team/github/unlink", { method: "POST" })).status).toBe(403);
  });

  it("lets a member take a never back", async () => {
    const { app, declined, removed } = setup();
    declined.add("mei");
    removed.add("mei");
    const response = await app.request("/team/github/decline", {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(await response.json()).toEqual({ available: true, choice: "removed", account: null });
    expect(declined.has("mei")).toBe(false);
    expect((await app.request("/team/github/decline", { method: "DELETE" })).status).toBe(403);
  });

  it("takes the member's account away when they say never", async () => {
    const { app, linked, declined } = setup();
    linked.set("mei", OCTOCAT);
    const response = await app.request("/team/github/decline", {
      method: "POST",
      headers: SAME_ORIGIN,
    });
    expect(await response.json()).toEqual({ available: true, choice: "declined", account: null });
    expect(linked.has("mei")).toBe(false);
    expect(declined.has("mei")).toBe(true);
  });
});
