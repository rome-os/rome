import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import {
  ChannelType,
  Client,
  PermissionFlagsBits,
  REST,
  RESTEvents,
  type APIRequest,
  type InternalRequest,
  type RateLimitData,
  type ResponseLike,
} from "discord.js";
import type { ConnectionApiRequest } from "../../../apps/platform-requests.js";
import { DiscordAdapter } from "./discord.js";

const BASE_REQUEST: ConnectionApiRequest = {
  method: "GET",
  path: "/users/@me",
  query: [],
  headers: {},
  body: null,
  timeoutMs: 30_000,
};

afterEach(() => {
  rs.useRealTimers();
  rs.restoreAllMocks();
});

describe("DiscordAdapter REST broker capability", () => {
  it("pins requests to Discord API v10 and keeps authentication provider-owned", async () => {
    const queue = rs.spyOn(REST.prototype, "queueRequest");
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });

    await expect(
      adapter.executeApiRequest({ ...BASE_REQUEST, path: "https://evil.example/users/@me" }),
    ).rejects.toThrow("absolute and protocol-relative endpoints are not accepted");
    await expect(
      adapter.executeApiRequest({
        ...BASE_REQUEST,
        headers: { Authorization: "Bot caller-owned" },
      }),
    ).rejects.toThrow("owned by the channel provider");
    expect(queue).not.toHaveBeenCalled();
  });

  it("shares one epoch-owned REST manager and projects safe response data", async () => {
    const managers = new Set<REST>();
    const queue = rs.spyOn(REST.prototype, "queueRequest").mockImplementation(async function (
      this: REST,
    ) {
      managers.add(this);
      return new Response(JSON.stringify({ id: "1" }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": "secret",
          "x-ratelimit-remaining": "4",
        },
      }) as unknown as ResponseLike;
    });
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });

    await expect(adapter.executeApiRequest(BASE_REQUEST)).resolves.toEqual({
      response: {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-ratelimit-remaining": "4",
        },
        body: { id: "1" },
      },
    });
    await adapter.executeApiRequest({ ...BASE_REQUEST, path: "/guilds/2" });

    expect(queue).toHaveBeenCalledTimes(2);
    expect(managers.size).toBe(1);
    expect(JSON.stringify(queue.mock.calls)).not.toContain("not-exposed");
  });

  it("returns the current 401 outcome before reporting a credential fault", async () => {
    const onGatewayFault = rs.fn();
    rs.spyOn(REST.prototype, "queueRequest").mockImplementation(async function (
      this: REST,
      request: InternalRequest,
    ) {
      const response = new Response(JSON.stringify({ message: "401: Unauthorized", code: 0 }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }) as unknown as ResponseLike;
      await this.emit(
        RESTEvents.Response,
        {
          method: request.method,
          path: request.fullRoute,
          route: request.fullRoute,
          options: {},
          data: { signal: request.signal },
          retries: 0,
        } as APIRequest,
        response,
      );
      throw new Error("discord.js projected 401");
    });
    const adapter = new DiscordAdapter({ botToken: "not-exposed", onGatewayFault });

    await expect(adapter.executeApiRequest(BASE_REQUEST)).resolves.toMatchObject({
      response: {
        status: 401,
        body: { message: "401: Unauthorized", code: 0 },
      },
    });
    expect(onGatewayFault).toHaveBeenCalledWith({
      kind: "credential",
      cause: expect.any(Error),
    });
  });

  it("returns Discord's 404 payload through the default undici transport", async () => {
    // The default transport shares one body between the Response event and
    // the response discord.js reads before it throws.
    const server = createServer((_request, response) => {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ message: "Unknown Message", code: 10008 }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const adapter = new DiscordAdapter({
        botToken: "not-exposed",
        rest: { api: `http://127.0.0.1:${port}/api` },
      });

      await expect(
        adapter.executeApiRequest({ ...BASE_REQUEST, path: "/channels/1/messages/2" }),
      ).resolves.toMatchObject({
        response: {
          status: 404,
          headers: { "content-type": "application/json" },
          body: { message: "Unknown Message", code: 10008 },
        },
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("returns a rate-limit failure instead of an intermediate 429 at the deadline", async () => {
    rs.useFakeTimers();
    rs.spyOn(REST.prototype, "queueRequest").mockImplementation(async function (
      this: REST,
      request: InternalRequest,
    ) {
      await this.emit(
        RESTEvents.Response,
        {
          method: request.method,
          path: request.fullRoute,
          route: request.fullRoute,
          options: {},
          data: { signal: request.signal },
          retries: 0,
        } as APIRequest,
        new Response(JSON.stringify({ message: "You are being rate limited." }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "60" },
        }) as unknown as ResponseLike,
      );
      await this.emit(RESTEvents.RateLimited, {
        global: false,
        method: "GET",
        url: "https://discord.com/api/v10/users/@me",
        route: "/users/@me",
        majorParameter: "global",
        hash: "/users/@me",
        limit: 1,
        timeToReset: 60_000,
        retryAfter: 60_000,
        sublimitTimeout: 0,
        scope: "user",
      } satisfies RateLimitData);
      return new Promise<ResponseLike>(() => undefined);
    });
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });

    const result = adapter.executeApiRequest({ ...BASE_REQUEST, timeoutMs: 1_000 });
    await rs.advanceTimersByTimeAsync(1_000);

    await expect(result).resolves.toEqual({
      error: {
        type: "rate_limit",
        message: "Discord's rate-limit wait exceeded the request deadline.",
        retryAfterMs: 60_000,
      },
    });
  });

  it("aborts queued broker requests when the credential epoch stops", async () => {
    rs.spyOn(Client.prototype, "destroy").mockResolvedValue();
    let signal: AbortSignal | undefined;
    rs.spyOn(REST.prototype, "queueRequest").mockImplementation(
      async (_request: InternalRequest) => {
        signal = _request.signal;
        return new Promise<ResponseLike>(() => undefined);
      },
    );
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });

    const result = adapter.executeApiRequest(BASE_REQUEST);
    await adapter.stop();

    expect(signal?.aborted).toBe(true);
    await expect(result).resolves.toEqual({
      error: {
        type: "network",
        message: "Discord connection changed before the request completed.",
      },
    });
  });

  it("refuses a broker request once the credential epoch has stopped, sending nothing", async () => {
    const queue = rs.spyOn(REST.prototype, "queueRequest");
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });
    await adapter.stop();

    await expect(adapter.executeApiRequest(BASE_REQUEST)).resolves.toMatchObject({
      error: { type: "network" },
    });
    expect(queue).not.toHaveBeenCalled();
  });

  it("stops an archive scan, and sends it no further requests, when the credential epoch stops", async () => {
    rs.spyOn(Client.prototype, "destroy").mockResolvedValue();
    const routes: string[] = [];
    let signal: AbortSignal | undefined;
    rs.spyOn(REST.prototype, "queueRequest").mockImplementation(
      async (request: InternalRequest) => {
        routes.push(request.fullRoute);
        signal = request.signal;
        return new Promise<ResponseLike>(() => undefined);
      },
    );
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });
    const chat = { name: "general", guildId: "9", guildName: "Rome", type: "text" as const };
    rs.spyOn(adapter, "listGuildChannels").mockReturnValue([
      { ...chat, id: "1" },
      { ...chat, id: "2" },
      { ...chat, id: "3" },
      { ...chat, id: "4" },
      { ...chat, id: "5" },
    ]);

    const scan = adapter.listArchivedThreads();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await adapter.stop();

    await expect(scan).rejects.toThrow("Discord connection stopped during the listing");
    expect(signal?.aborted).toBe(true);
    // One request from each of the four readers, and none after the stop.
    expect(routes).toHaveLength(4);
  });

  it("stops the other readers of an archive scan when one chat's read fails", async () => {
    const signals: AbortSignal[] = [];
    rs.spyOn(REST.prototype, "queueRequest").mockImplementation(
      async (request: InternalRequest) => {
        if (request.signal) signals.push(request.signal);
        if (request.fullRoute.startsWith("/channels/1/")) {
          throw Object.assign(new Error("Internal Server Error"), { status: 500 });
        }
        return new Promise<ResponseLike>(() => undefined);
      },
    );
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });
    const chat = { name: "general", guildId: "9", guildName: "Rome", type: "text" as const };
    rs.spyOn(adapter, "listGuildChannels").mockReturnValue([
      { ...chat, id: "1" },
      { ...chat, id: "2" },
    ]);

    await expect(adapter.listArchivedThreads()).rejects.toThrow("Discord chat 1");
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it("refuses an archive scan once the credential epoch has stopped, sending nothing", async () => {
    rs.spyOn(Client.prototype, "destroy").mockResolvedValue();
    const queued = rs.spyOn(REST.prototype, "queueRequest");
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });
    rs.spyOn(adapter, "listGuildChannels").mockReturnValue([
      { id: "1", name: "general", guildId: "9", guildName: "Rome", type: "text" },
    ]);
    await adapter.stop();

    await expect(adapter.listArchivedThreads()).rejects.toThrow("Discord connection has stopped");
    expect(queued).not.toHaveBeenCalled();
  });

  it("reports a 401 during an archive scan as a rejected credential", async () => {
    rs.spyOn(REST.prototype, "get").mockRejectedValue(
      Object.assign(new Error("401: Unauthorized"), { status: 401 }),
    );
    const onGatewayFault = rs.fn();
    const adapter = new DiscordAdapter({ botToken: "not-exposed", onGatewayFault });
    rs.spyOn(adapter, "listGuildChannels").mockReturnValue([
      { id: "1", name: "general", guildId: "9", guildName: "Rome", type: "text" },
    ]);

    await expect(adapter.listArchivedThreads()).rejects.toThrow();
    expect(onGatewayFault).toHaveBeenCalledWith(expect.objectContaining({ kind: "credential" }));
  });

  it("sees a private thread only as a member of it, or as one who manages threads", () => {
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });
    const granted = (manages: boolean) => ({
      has: (permission: bigint | bigint[]) =>
        permission === PermissionFlagsBits.ManageThreads ? manages : true,
    });
    let manages = false;
    const threads = new Map([
      ["1", { type: ChannelType.PrivateThread, joined: true }],
      ["2", { type: ChannelType.PrivateThread, joined: false }],
      ["3", { type: ChannelType.PublicThread, joined: false }],
    ]);
    const guild = {
      channels: { cache: threads },
      members: { me: { permissionsIn: () => granted(manages) } },
    };
    (adapter as unknown as { client: { guilds: { cache: Map<string, unknown> } } }).client = {
      guilds: { cache: new Map([["9", guild]]) },
    };
    const thread = (id: string) => ({
      id,
      name: `thread ${id}`,
      guildId: "9",
      guildName: "Rome",
      type: "thread" as const,
      parentId: "4",
    });

    expect(["1", "2", "3"].map((id) => adapter.sees(thread(id)))).toEqual([true, false, true]);
    manages = true;
    expect(adapter.sees(thread("2"))).toBe(true);
  });

  it("counts a thread as seen when discord.js answers no permissions for it", () => {
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });
    // A thread whose parent has left the cache answers null.
    const guild = {
      channels: { cache: new Map([["1", { type: ChannelType.PrivateThread, joined: false }]]) },
      members: { me: { permissionsIn: () => null } },
    };
    (adapter as unknown as { client: { guilds: { cache: Map<string, unknown> } } }).client = {
      guilds: { cache: new Map([["9", guild]]) },
    };

    expect(
      adapter.sees({
        id: "1",
        name: "thread 1",
        guildId: "9",
        guildName: "Rome",
        type: "thread",
        parentId: "4",
      }),
    ).toBe(true);
  });

  it("lists a media chat as a forum, so a listing reads its archived posts", () => {
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });
    const chat = (id: string, type: ChannelType) => ({
      id,
      name: `chat ${id}`,
      type,
      parentId: null,
      isThread: () => false,
    });
    const guild = {
      id: "9",
      name: "Rome",
      channels: {
        cache: new Map([
          ["1", chat("1", ChannelType.GuildForum)],
          ["2", chat("2", ChannelType.GuildMedia)],
          ["3", chat("3", ChannelType.GuildVoice)],
        ]),
      },
    };
    (adapter as unknown as { client: unknown }).client = {
      isReady: () => true,
      guilds: { cache: new Map([["9", guild]]) },
    };

    expect(adapter.listGuildChannels().map((each) => [each.id, each.type])).toEqual([
      ["1", "forum"],
      ["2", "forum"],
    ]);
  });

  it("stops a history read, and sends it no further requests, when the credential epoch stops", async () => {
    rs.spyOn(Client.prototype, "destroy").mockResolvedValue();
    const routes: string[] = [];
    let signal: AbortSignal | undefined;
    rs.spyOn(REST.prototype, "queueRequest").mockImplementation(
      async (request: InternalRequest) => {
        routes.push(request.fullRoute);
        signal = request.signal;
        return new Promise<ResponseLike>(() => undefined);
      },
    );
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });

    const read = adapter.readHistory("100000000000000003" as never, { limit: 5 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await adapter.stop();

    await expect(read).rejects.toThrow("Discord connection stopped during the read");
    expect(signal?.aborted).toBe(true);
    await expect(adapter.readHistory("100000000000000003" as never, { limit: 5 })).rejects.toThrow(
      "Discord connection has stopped",
    );
    expect(routes).toHaveLength(1);
  });

  it("ends a history read when the epoch stops during its permission check", async () => {
    rs.spyOn(Client.prototype, "destroy").mockResolvedValue();
    const routes: string[] = [];
    rs.spyOn(REST.prototype, "get").mockImplementation((async (route: string) => {
      routes.push(route);
      // The chat answers once; the permission check's requests then hang.
      if (routes.length === 1) return { id: "3", type: 0, guild_id: "9" };
      return new Promise(() => undefined);
    }) as never);
    const adapter = new DiscordAdapter({ botToken: "not-exposed" });
    const client = (adapter as unknown as { client: { user: unknown } }).client;
    Object.defineProperty(client, "user", { value: { id: "1" }, configurable: true });

    const read = adapter.readHistory("3" as never, { limit: 5 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sent = routes.length;
    await adapter.stop();

    await expect(read).rejects.toThrow("Discord connection stopped during the read");
    // The chat, then the guild and the bot's member side by side.
    expect(sent).toBe(3);
    expect(routes).toHaveLength(sent);
  });

  it("reports a 401 on a history read as a rejected credential", async () => {
    rs.spyOn(REST.prototype, "get").mockRejectedValue(
      Object.assign(new Error("401: Unauthorized"), { status: 401 }),
    );
    const onGatewayFault = rs.fn();
    const adapter = new DiscordAdapter({ botToken: "not-exposed", onGatewayFault });

    await expect(adapter.readHistory("3" as never, { limit: 5 })).rejects.toThrow();
    expect(onGatewayFault).toHaveBeenCalledWith(expect.objectContaining({ kind: "credential" }));
  });
});
