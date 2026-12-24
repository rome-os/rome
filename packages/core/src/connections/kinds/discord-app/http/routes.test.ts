import { describe, expect, it } from "@rstest/core";
import type { DiscordAppCloud } from "../worker.js";
import { Effect } from "effect";
import { DiscordAppUnreachable, refusal } from "../errors.js";
import { discordApp } from "../index.js";
import { discordAppRoutes } from "./routes.js";

const SAME_ORIGIN = { "sec-fetch-site": "same-origin" };

type Deps = Parameters<typeof discordAppRoutes>[0];

function fakeCloud(over: Partial<DiscordAppCloud> = {}): DiscordAppCloud {
  return {
    bindings: () =>
      Effect.succeed({
        servers: [
          { serverId: "5", serverName: "Lab", createdAt: 1, installationId: "inst-5" },
          { serverId: "6", serverName: "Old", createdAt: 1 },
        ],
        users: [{ userId: "7", createdAt: 2 }],
      }),
    servers: () =>
      Effect.succeed([
        { id: "5", name: "Lab renamed", icon: "https://cdn.discordapp.com/icons/5/h.png?size=96" },
      ]),
    installUrl: (byAccountId?: string) =>
      Effect.succeed(
        `https://discord.com/oauth2/authorize${byAccountId ? `?by=${byAccountId}` : ""}`,
      ),
    removeServer: () => Effect.succeed({ removed: true, left: false }),
    accountLinkUrl: ({ personId, byAccountId }: { personId: string; byAccountId?: string }) =>
      Effect.succeed(
        `https://discord.com/oauth2/authorize?person=${personId}&by=${byAccountId ?? ""}`,
      ),
    removeUser: () => Effect.succeed({ removed: true }),
    ...over,
  } as DiscordAppCloud;
}

function routesDeps(over: Partial<DiscordAppCloud> = {}): Deps {
  return {
    cloud: fakeCloud(over),
    nameOf: async (userId) => (userId === "7" ? "Ray" : undefined),
    requester: async () => "acct-member",
    isOn: () => true,
    isTrusted: async (installationId) => installationId === "inst-5",
    serverRemoved: async () => {},
    person: async () => "person-1",
    accounts: {
      of: async (personId) =>
        personId === "person-1" ? { userId: "7", name: "ray", avatarUrl: null } : null,
      teamNames: async () => ({
        "mei@example.test": { userId: "8", name: "Mei", avatarUrl: null },
      }),
      guardian: async () => null,
      unlinked: async () => {},
    },
  };
}

function app(over: Partial<DiscordAppCloud> = {}, deps: Partial<Deps> = {}) {
  return discordAppRoutes({ ...routesDeps(over), ...deps });
}

describe("the dashboard's routes for Rome's Discord bot", () => {
  it("lists the servers as Discord shows them and the guardian's accounts by their persons' names", async () => {
    const response = await app().request("/connections/discord-app/servers");
    expect(await response.json()).toEqual({
      servers: [
        {
          serverId: "5",
          serverName: "Lab renamed",
          serverIcon: "https://cdn.discordapp.com/icons/5/h.png?size=96",
          createdAt: 1,
          installationId: "inst-5",
          trusted: true,
        },
        {
          // Rome Cloud named no installation, so nobody can have trusted it.
          serverId: "6",
          serverName: "Old",
          serverIcon: null,
          createdAt: 1,
          installationId: null,
          trusted: false,
        },
      ],
      users: [{ userId: "7", createdAt: 2, name: "Ray" }],
    });
  });

  it("still lists the servers, with stored names and no icons, when Discord can't say", async () => {
    const response = await app({
      servers: () => Effect.fail(refusal("http_503", 503)),
    }).request("/connections/discord-app/servers");
    expect(((await response.json()) as { servers: unknown[] }).servers[0]).toEqual({
      serverId: "5",
      serverName: "Lab",
      serverIcon: null,
      createdAt: 1,
      installationId: "inst-5",
      trusted: true,
    });
  });

  it("hands out the link that adds the bot, and removes a server", async () => {
    const link = await app().request("/connections/discord-app/install-link", {
      method: "POST",
      headers: SAME_ORIGIN,
    });
    // The link names the person who asked for it, so only they may finish.
    expect(await link.json()).toEqual({
      url: "https://discord.com/oauth2/authorize?by=acct-member",
    });
    const removed = await app().request("/connections/discord-app/servers/5", {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(await removed.json()).toEqual({ removed: true, left: false });
    const bad = await app().request("/connections/discord-app/servers/x", {
      method: "DELETE",
      headers: SAME_ORIGIN,
    });
    expect(bad.status).toBe(400);
  });

  it("tells of a server Rome was removed from, and of none that the Worker kept", async () => {
    const gone: string[] = [];
    const remove = (over: Partial<DiscordAppCloud> = {}) =>
      app(over, { serverRemoved: async (id) => void gone.push(id) }).request(
        "/connections/discord-app/servers/5",
        { method: "DELETE", headers: SAME_ORIGIN },
      );
    const refused = await remove({ removeServer: () => Effect.fail(refusal("http_503", 503)) });
    expect(refused.status).toBe(502);
    expect(gone).toEqual([]);
    expect((await remove()).status).toBe(200);
    expect(gone).toEqual(["5"]);
  });

  it("refuses a cross-site change, and passes a refusal on in the guardian's words", async () => {
    const crossSite = await app().request("/connections/discord-app/install-link", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site", origin: "https://evil.test" },
    });
    expect(crossSite.status).toBe(403);
    const down = await app({
      bindings: () => Effect.fail(refusal("discord_unavailable", 503)),
    }).request("/connections/discord-app/servers");
    expect(down.status).toBe(502);
    expect(await down.json()).toMatchObject({
      error: "Discord is unavailable right now. Try again later.",
    });
  });
});

describe("each person's own Discord account, for Settings → Team", () => {
  it("shows the person's account, whether their direct messages come here, and the team's names", async () => {
    const response = await app().request("/connections/discord-app/team");
    expect(await response.json()).toEqual({
      on: true,
      you: { userId: "7", name: "ray", avatarUrl: null },
      directHere: true,
      guardian: null,
      members: { "mei@example.test": { userId: "8", name: "Mei", avatarUrl: null } },
    });
    const elsewhere = await app({
      bindings: () => Effect.succeed({ servers: [], users: [{ userId: "8", createdAt: 1 }] }),
    }).request("/connections/discord-app/team");
    expect(((await elsewhere.json()) as { directHere: unknown }).directHere).toBe(false);
  });

  it("says nothing of direct messages when the Worker can't say or the bot is off", async () => {
    const down = await app({
      bindings: () => Effect.fail(refusal("http_503", 503)),
    }).request("/connections/discord-app/team");
    expect(((await down.json()) as { directHere: unknown }).directHere).toBeNull();
    const off = await app({}, { isOn: () => false }).request("/connections/discord-app/team");
    expect(await off.json()).toMatchObject({ on: false, directHere: null });
  });

  it("hands the signed-in person a link that names them twice", async () => {
    const response = await app().request("/connections/discord-app/account-link", {
      method: "POST",
      headers: SAME_ORIGIN,
    });
    expect(await response.json()).toEqual({
      url: "https://discord.com/oauth2/authorize?person=person-1&by=acct-member",
    });
  });

  it("refuses a link or a disconnect to anyone but the person's own browser", async () => {
    const nobody = app({}, { person: async () => null });
    for (const [path, method] of [
      ["/connections/discord-app/account-link", "POST"],
      ["/connections/discord-app/account", "DELETE"],
    ] as const) {
      expect((await nobody.request(path, { method, headers: SAME_ORIGIN })).status).toBe(403);
      const crossSite = await app().request(path, {
        method,
        headers: { "sec-fetch-site": "cross-site", origin: "https://evil.test" },
      });
      expect(crossSite.status).toBe(403);
    }
  });

  it("disconnects: the direct messages stop first, then the account belongs to nobody", async () => {
    const steps: string[] = [];
    const response = await app(
      {
        removeUser: (userId: string) =>
          Effect.sync(() => {
            steps.push(`stop ${userId}`);
            return { removed: true };
          }),
      },
      {
        accounts: {
          of: async () => ({ userId: "7", name: "ray", avatarUrl: null }),
          teamNames: async () => ({}),
          guardian: async () => null,
          unlinked: async (personId, userId) => {
            steps.push(`forget ${personId} ${userId}`);
          },
        },
      },
    ).request("/connections/discord-app/account", { method: "DELETE", headers: SAME_ORIGIN });
    expect(await response.json()).toEqual({ removed: true });
    expect(steps).toEqual(["stop 7", "forget person-1 7"]);
  });

  it("keeps the account when the Worker refuses to stop its direct messages", async () => {
    let forgot = false;
    const response = await app(
      {
        removeUser: () => Effect.fail(refusal("http_503", 503)),
      },
      {
        accounts: {
          of: async () => ({ userId: "7", name: "ray", avatarUrl: null }),
          teamNames: async () => ({}),
          guardian: async () => null,
          unlinked: async () => {
            forgot = true;
          },
        },
      },
    ).request("/connections/discord-app/account", { method: "DELETE", headers: SAME_ORIGIN });
    expect(response.status).toBe(502);
    expect(forgot).toBe(false);
  });

  it("names the installations Rome is in, with their places, while the bot is on, skipping any Rome Cloud did not name", async () => {
    const mount = (isOn: () => boolean) =>
      discordApp({ ...routesDeps(), isOn, depositUrl: async () => null });
    expect(await mount(() => true).installations?.()).toEqual([{ id: "inst-5", name: "Lab" }]);
    expect(await mount(() => false).installations?.()).toEqual([]);
  });

  // The trust route tells "Rome is not in it" from "Rome Cloud can't say" only
  // while this rejects.
  it("fails to name the installations when Rome Cloud cannot say", async () => {
    const down = discordApp({
      ...routesDeps({
        bindings: () =>
          Effect.fail(new DiscordAppUnreachable({ message: "Rome Cloud is down", cause: null })),
      }),
      depositUrl: async () => null,
    });
    await expect(down.installations?.()).rejects.toThrow("Rome Cloud is down");
  });

  it("does not blame Discord when Rome cannot read which installations are trusted", async () => {
    const response = await app(
      {},
      {
        isTrusted: async () => {
          throw new Error("database is locked");
        },
      },
    ).request("/connections/discord-app/servers");
    expect(response.status).toBe(500);
  });
});
