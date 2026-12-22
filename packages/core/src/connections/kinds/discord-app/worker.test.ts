import { describe, expect, it, rs } from "@rstest/core";
import { DiscordAppCredentialRefused, DiscordAppRefused } from "./errors.js";
import { runDiscordApp } from "./run.js";

rs.mock("../../../instance/instance-identity.js", () => ({
  cloudBearer: async () => "instance-jwt",
}));
rs.mock("../../../instance/rome-cloud-origin.js", () => ({
  getRomeCloudOrigin: () => "https://cloud.test",
}));

const { romeCloudDiscordApp } = await import("./worker.js");

function answering(status: number, body: unknown) {
  const calls: Array<{ url: string; method: string; auth: string | null; body: unknown }> = [];
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    calls.push({
      url: url.toString(),
      method: String(init.method),
      auth: new Headers(init.headers).get("authorization"),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    return Response.json(body, { status });
  }) as unknown as typeof fetch;
  return { cloud: romeCloudDiscordApp(fetchImpl), calls };
}

describe("the Discord gateway Worker and Rome Cloud, as the instance calls them", () => {
  it("connects with the instance's token and the mailbox's address", async () => {
    const { cloud, calls } = answering(200, {
      botId: "1",
      botUsername: "Rome",
      depositKey: "k",
    });
    expect(await runDiscordApp(cloud.connect("https://ingest.test/h/abc.sig"))).toEqual({
      botId: "1",
      botUsername: "Rome",
      depositKey: "k",
    });
    expect(calls).toEqual([
      {
        url: "https://discord.romeos.io/v1/connect",
        method: "POST",
        auth: "Bearer instance-jwt",
        body: { depositUrl: "https://ingest.test/h/abc.sig" },
      },
    ]);
  });

  it("words each refusal for the guardian, and tells a refused token apart", async () => {
    const refused = await runDiscordApp(
      answering(401, { error: "invalid_token" }).cloud.bindings(),
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(DiscordAppCredentialRefused);
    const busy = await runDiscordApp(
      answering(503, { error: "discord_unavailable" }).cloud.connect("https://ingest.test/h/a.b"),
    ).catch((error: unknown) => error);
    expect((busy as Error).message).toBe("Discord is unavailable right now. Try again later.");
    expect(busy).not.toBeInstanceOf(DiscordAppCredentialRefused);
  });

  it("posts, reacts and types through the Worker's Discord proxy, mentioning people only", async () => {
    const { cloud, calls } = answering(200, { id: "555555555555555555" });
    expect(
      await runDiscordApp(
        cloud.send({
          channelId: "444444444444444444",
          content: "hi",
          replyTo: "333333333333333333",
        }),
      ),
    ).toEqual({ id: "555555555555555555" });
    await runDiscordApp(cloud.send({ channelId: "444444444444444444", content: "again" }));
    await runDiscordApp(cloud.typing("444444444444444444"));
    await runDiscordApp(
      cloud.react({
        channelId: "444444444444444444",
        messageId: "333333333333333333",
        emoji: "1️⃣",
      }),
    );
    await runDiscordApp(
      cloud.unreact({
        channelId: "444444444444444444",
        messageId: "333333333333333333",
        emoji: "👀",
      }),
    );
    const base = "https://discord.romeos.io/v1/discord/channels/444444444444444444";
    expect(calls).toEqual([
      {
        url: `${base}/messages`,
        method: "POST",
        auth: "Bearer instance-jwt",
        body: {
          content: "hi",
          allowed_mentions: { parse: ["users"], replied_user: false },
          message_reference: { message_id: "333333333333333333", fail_if_not_exists: false },
        },
      },
      {
        url: `${base}/messages`,
        method: "POST",
        auth: "Bearer instance-jwt",
        body: { content: "again", allowed_mentions: { parse: ["users"], replied_user: false } },
      },
      { url: `${base}/typing`, method: "POST", auth: "Bearer instance-jwt", body: undefined },
      {
        url: `${base}/messages/333333333333333333/reactions/${encodeURIComponent("1️⃣")}/@me`,
        method: "PUT",
        auth: "Bearer instance-jwt",
        body: undefined,
      },
      {
        url: `${base}/messages/333333333333333333/reactions/${encodeURIComponent("👀")}/@me`,
        method: "DELETE",
        auth: "Bearer instance-jwt",
        body: undefined,
      },
    ]);
  });

  it("puts nothing but Discord ids into a proxy path", async () => {
    const { cloud, calls } = answering(200, { id: "1" });
    await expect(runDiscordApp(cloud.typing("../../users/@me"))).rejects.toThrow(
      "is not a Discord id",
    );
    await expect(
      runDiscordApp(cloud.react({ channelId: "4", messageId: "x/y", emoji: "👍" })),
    ).rejects.toThrow("is not a Discord id");
    expect(calls).toEqual([]);
  });

  it("tells Discord's own refusals apart from a refused Rome", async () => {
    const gone = await runDiscordApp(
      answering(404, { message: "Unknown Message", code: 10008 }).cloud.react({
        channelId: "4",
        messageId: "3",
        emoji: "👍",
      }),
    ).catch((error: unknown) => error);
    expect((gone as Error).message).toBe("That Discord message or channel is gone.");
    const botToken = await runDiscordApp(
      answering(401, { message: "401: Unauthorized", code: 0 }).cloud.typing("4"),
    ).catch((error: unknown) => error);
    expect(botToken).not.toBeInstanceOf(DiscordAppCredentialRefused);
    expect((botToken as Error).message).toBe(
      "Discord did not accept Rome's bot right now. Try again later.",
    );
    const elsewhere = await runDiscordApp(
      answering(403, { error: "not_bound" }).cloud.typing("4"),
    ).catch((error: unknown) => error);
    expect((elsewhere as Error).message).toBe("Rome is no longer in that Discord server.");
  });

  it("reads Discord's REST API through the proxy for a history read, its query kept", async () => {
    const { cloud, calls } = answering(200, [{ id: "9" }]);
    expect(
      await runDiscordApp(
        cloud.get("/channels/4/messages", new URLSearchParams({ limit: "100", before: "3" })),
      ),
    ).toEqual([{ id: "9" }]);
    expect(await runDiscordApp(cloud.get("/channels/4"))).toEqual([{ id: "9" }]);
    expect(calls.map(({ url, method, auth }) => ({ url, method, auth }))).toEqual([
      {
        url: "https://discord.romeos.io/v1/discord/channels/4/messages?limit=100&before=3",
        method: "GET",
        auth: "Bearer instance-jwt",
      },
      {
        url: "https://discord.romeos.io/v1/discord/channels/4",
        method: "GET",
        auth: "Bearer instance-jwt",
      },
    ]);
    const refused = await runDiscordApp(
      answering(403, { message: "Missing Access", code: 50001 }).cloud.get("/channels/4"),
    ).catch((error: unknown) => error);
    expect(refused).toMatchObject({ status: 403 });
  });

  it("asks Rome Cloud for the link that adds the bot, and takes only Discord's", async () => {
    const { cloud, calls } = answering(200, { url: "https://discord.com/oauth2/authorize?x=1" });
    expect(await runDiscordApp(cloud.installUrl())).toBe(
      "https://discord.com/oauth2/authorize?x=1",
    );
    expect(calls[0]?.url).toBe("https://cloud.test/api/instance/discord/install-url");
    expect(calls[0]?.body).toBeUndefined();
    const named = answering(200, { url: "https://discord.com/oauth2/authorize?x=1" });
    await runDiscordApp(named.cloud.installUrl("acct-member"));
    expect(named.calls[0]?.body).toEqual({ byAccountId: "acct-member" });
    await expect(
      runDiscordApp(answering(200, { url: "https://evil.test/" }).cloud.installUrl()),
    ).rejects.toBeInstanceOf(DiscordAppRefused);
  });

  it("asks Rome Cloud for a person's account link, naming them twice", async () => {
    const { cloud, calls } = answering(200, { url: "https://discord.com/oauth2/authorize?y=1" });
    expect(
      await runDiscordApp(
        cloud.accountLinkUrl({ personId: "person-1", byAccountId: "acct-member" }),
      ),
    ).toBe("https://discord.com/oauth2/authorize?y=1");
    expect(calls[0]).toMatchObject({
      url: "https://cloud.test/api/instance/discord/link-url",
      method: "POST",
      body: { personId: "person-1", byAccountId: "acct-member" },
    });
    await expect(
      runDiscordApp(
        answering(200, { url: "https://evil.test/" }).cloud.accountLinkUrl({ personId: "p" }),
      ),
    ).rejects.toThrow();
  });

  it("stops one account's direct messages and opens a direct message, by Discord ids only", async () => {
    const stop = answering(200, { removed: true });
    expect(await runDiscordApp(stop.cloud.removeUser("123"))).toEqual({ removed: true });
    expect(stop.calls[0]).toMatchObject({
      url: "https://discord.romeos.io/v1/bindings/users/123",
      method: "DELETE",
    });
    const open = answering(200, { id: "456", type: 1 });
    expect(await runDiscordApp(open.cloud.openDirect("123"))).toBe("456");
    expect(open.calls[0]).toMatchObject({
      url: "https://discord.romeos.io/v1/discord/users/@me/channels",
      method: "POST",
      body: { recipient_id: "123" },
    });
    await expect(runDiscordApp(stop.cloud.removeUser("../x"))).rejects.toThrow();
  });

  it("reads this instance's servers through the proxy, with icons only from icon hashes", async () => {
    const { cloud, calls } = answering(200, [
      { id: "500000000000000005", name: "Lab", icon: "a".repeat(32) },
      { id: "500000000000000006", name: "Hikes", icon: null },
      { id: "500000000000000007", name: "Odd", icon: "../x" },
      { id: "not an id", name: "Bad" },
    ]);
    expect(await runDiscordApp(cloud.servers())).toEqual([
      {
        id: "500000000000000005",
        name: "Lab",
        icon: `https://cdn.discordapp.com/icons/500000000000000005/${"a".repeat(32)}.png?size=96`,
      },
      { id: "500000000000000006", name: "Hikes", icon: null },
      { id: "500000000000000007", name: "Odd", icon: null },
    ]);
    expect(calls[0]?.method).toBe("GET");
    expect(new URL(calls[0]?.url ?? "").pathname).toBe("/v1/discord/users/@me/guilds");
  });

  it("passes the discord CLI's REST calls to the proxy as they are, and Discord's answer back", async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      calls.push({
        url: url.toString(),
        method: String(init.method),
        headers: new Headers(init.headers),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      return Response.json([{ id: "9", content: "hello" }], {
        status: 200,
        headers: { "x-ratelimit-remaining": "4", "set-cookie": "a=b" },
      });
    }) as unknown as typeof fetch;
    const cloud = romeCloudDiscordApp(fetchImpl);
    const read = await runDiscordApp(
      cloud.api({
        method: "GET",
        path: "/channels/444444444444444444/messages",
        query: [
          ["limit", "50"],
          ["before", "333333333333333333"],
        ],
        headers: { "x-audit-log-reason": "why", authorization: "Bot stolen" },
        body: null,
        timeoutMs: 5000,
      }),
    );
    expect(read).toEqual({
      response: {
        status: 200,
        headers: { "content-type": "application/json", "x-ratelimit-remaining": "4" },
        body: [{ id: "9", content: "hello" }],
      },
    });
    await runDiscordApp(
      cloud.api({
        method: "POST",
        path: "/channels/444444444444444444/messages",
        query: [],
        headers: {},
        body: { content: "hi" },
        timeoutMs: 5000,
      }),
    );
    expect(calls.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
      {
        url: "https://discord.romeos.io/v1/discord/channels/444444444444444444/messages?limit=50&before=333333333333333333",
        method: "GET",
        body: undefined,
      },
      {
        url: "https://discord.romeos.io/v1/discord/channels/444444444444444444/messages",
        method: "POST",
        body: { content: "hi" },
      },
    ]);
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer instance-jwt");
    expect(calls[0]?.headers.get("x-audit-log-reason")).toBe("why");
    expect(calls[0]?.headers.get("content-type")).toBeNull();
    expect(calls[1]?.headers.get("content-type")).toBe("application/json");
  });

  it("hands back Discord's and the proxy's refusals, and throws only for a refused Rome", async () => {
    const request = {
      method: "GET" as const,
      path: "/channels/4/messages",
      query: [],
      headers: {},
      body: null,
      timeoutMs: 5000,
    };
    expect(
      await runDiscordApp(answering(403, { error: "not_bound" }).cloud.api(request)),
    ).toMatchObject({
      response: { status: 403, body: { error: "not_bound" } },
    });
    expect(
      await runDiscordApp(
        answering(401, { message: "401: Unauthorized", code: 0 }).cloud.api(request),
      ),
    ).toMatchObject({ response: { status: 401 } });
    const refused = await runDiscordApp(
      answering(401, { error: "invalid_token" }).cloud.api(request),
    ).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(DiscordAppCredentialRefused);
    const down = romeCloudDiscordApp((async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch);
    expect(await runDiscordApp(down.api(request))).toEqual({
      error: { type: "network", message: "Rome could not reach Discord's service." },
    });
  });

  it("gives up on a discord CLI call when its time is out, and ends the request", async () => {
    let ended = false;
    const cloud = romeCloudDiscordApp(
      ((_url: URL, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            ended = true;
            reject(init.signal?.reason);
          });
        })) as unknown as typeof fetch,
    );
    const answer = await runDiscordApp(
      cloud.api({
        method: "GET",
        path: "/channels/4",
        query: [],
        headers: {},
        body: null,
        timeoutMs: 5,
      }),
    );
    expect(answer).toEqual({
      error: { type: "timeout", message: "Discord did not answer in time." },
    });
    expect(ended).toBe(true);
  });

  it("reads the bindings, keeping only well-formed rows", async () => {
    const { cloud } = answering(200, {
      servers: [
        { serverId: "5", serverName: "Lab", createdAt: 10, installationId: "inst-5" },
        { serverId: "6", serverName: "Old", createdAt: 9, installationId: 6 },
        { serverName: "no id" },
      ],
      users: [{ userId: "7", createdAt: 11 }, {}],
    });
    expect(await runDiscordApp(cloud.bindings())).toEqual({
      servers: [
        { serverId: "5", serverName: "Lab", createdAt: 10, installationId: "inst-5" },
        { serverId: "6", serverName: "Old", createdAt: 9 },
      ],
      users: [{ userId: "7", createdAt: 11 }],
    });
  });

  it("refuses an answer without both lists, so no status reads it as bound nowhere", async () => {
    for (const body of [
      {},
      { servers: [] },
      null,
      { servers: [{ serverName: "Lab" }], users: [] },
    ]) {
      const refused = await runDiscordApp(answering(200, body).cloud.bindings()).catch(
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(DiscordAppRefused);
      expect(refused).not.toBeInstanceOf(DiscordAppCredentialRefused);
    }
    expect(
      await runDiscordApp(answering(200, { servers: [], users: [] }).cloud.bindings()),
    ).toEqual({
      servers: [],
      users: [],
    });
  });
});
