import { afterEach, describe, expect, it, rs } from "@rstest/core";
import type { DiscordBrokerRequest } from "@rome/api-types/discord-broker";
import { Effect } from "effect";
import { NO_EVENTS } from "../../test/no-events.js";
import type { ConnectionApiResult } from "../../apps/platform-requests.js";
import type { ConnectionState } from "../../connections/types.js";
import { CredentialRejected } from "../../connections/errors.js";
import { settled } from "../../connections/actor/messaging-client.js";
import {
  NotRun,
  RomeConnections,
  type ToolCall,
} from "../../connections/connection-layer/connections.js";
import { discordAppCase } from "../../connections/kinds/discord-app/test-case.js";
import type { ApiDeps } from "../deps.js";
import { discordCliRoutes } from "./discord-cli.js";

const SETUP_KEYS = {
  new: "discord",
  existing: "discord-1",
} as const;

function appWith(
  execute?: (request: unknown) => Promise<ConnectionApiResult>,
  opts: {
    activeSetup?: "new" | "existing";
    botState?: ConnectionState;
  } = {},
) {
  return discordCliRoutes(
    {
      setupManager: opts.activeSetup
        ? ({
            activeFor: (idOrKind: string, grant: string) =>
              idOrKind === SETUP_KEYS[opts.activeSetup!] && grant === "bot" ? "setup-1" : null,
          } as NonNullable<ApiDeps["setupManager"]>)
        : undefined,
      connectionRegistry:
        execute || opts.activeSetup === "existing" || opts.botState
          ? ({
              find: (service: string) =>
                service === "discord"
                  ? [
                      {
                        id: "discord-1",
                        isUnlocked: (capability: string) => capability === "act" && !!execute,
                        state: () => opts.botState ?? null,
                        act: execute
                          ? {
                              operations: () => [
                                {
                                  name: "discord.api.request",
                                  description: "Execute a Discord REST request",
                                  inputSchema: {},
                                },
                              ],
                              invoke: ({ input }: { input?: unknown }) => execute(input),
                            }
                          : null,
                      },
                    ]
                  : [],
            } as unknown as NonNullable<ApiDeps["connectionRegistry"]>)
          : undefined,
    },
    "127.0.0.1",
  );
}

describe("Discord CLI loopback broker routes", () => {
  it("fails route registration closed on a non-loopback listener", () => {
    expect(() => discordCliRoutes({}, "0.0.0.0")).toThrow("loopback");
  });

  it("reports a missing current Discord epoch without calling Discord", async () => {
    const response = await appWith().request("/_internal/discord/auth");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      version: 1,
      error: {
        type: "not_authenticated",
        message: "Discord is not connected through Rome. Connect it in Settings -> Connections.",
      },
    });
  });

  it.each([
    "new",
    "existing",
  ] as const)("reports an in-progress %s Discord setup as not paired", async (activeSetup) => {
    const response = await appWith(undefined, { activeSetup }).request("/_internal/discord/auth");
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      version: 1,
      error: {
        type: "not_paired",
        message:
          "Discord connection setup is in progress, but your account is not paired yet. Finish pairing in Settings -> Connections.",
      },
    });
  });

  it("keeps a broken Discord bot distinguishable from missing auth", async () => {
    const response = await appWith(undefined, { botState: "broken" }).request(
      "/_internal/discord/auth",
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      version: 1,
      error: {
        type: "credential_rejected",
        status: 401,
        message:
          "Discord rejected Rome's bot credential. Reconnect Discord in Settings -> Connections.",
      },
    });
  });

  it("reports a credential rejection from the current Discord Act", async () => {
    const response = await appWith(async () => {
      throw new CredentialRejected({ grant: "bot" });
    }).request("/_internal/discord/auth");

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      version: 1,
      error: {
        type: "credential_rejected",
        status: 401,
        message:
          "Discord rejected Rome's bot credential. Reconnect Discord in Settings -> Connections.",
      },
    });
  });

  it("auth checks the live /users/@me identity", async () => {
    const execute = rs.fn(
      async (): Promise<ConnectionApiResult> => ({
        response: {
          status: 200,
          headers: { "content-type": "application/json" },
          body: { id: "1", username: "rome-bot" },
        },
      }),
    );
    const response = await appWith(execute).request("/_internal/discord/auth");
    expect(response.status).toBe(200);
    expect(execute).toHaveBeenCalledWith({
      method: "GET",
      path: "/users/@me",
      query: [],
      headers: {},
      body: null,
      timeoutMs: 30_000,
    });
  });

  it("revalidates hand-crafted requests and protected headers", async () => {
    const execute = rs.fn();
    const response = await appWith(execute).request("/_internal/discord/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        version: 1,
        method: "GET",
        endpoint: "https://evil.example/users/@me",
        query: [],
        headers: { Authorization: "Bot stolen" },
        body: null,
        timeoutMs: 30_000,
      }),
    });
    expect(response.status).toBe(400);
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects an oversized broker request before dispatch", async () => {
    const execute = rs.fn();
    const response = await appWith(execute).request("/_internal/discord/api", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(1024 * 1024 + 1),
      },
      body: "{}",
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      version: 1,
      error: { type: "request_too_large" },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("returns completed Discord errors over local HTTP 200 and strips unsafe headers", async () => {
    const execute = rs.fn(async () => ({
      response: {
        status: 403,
        headers: {
          "Set-Cookie": "secret",
          Authorization: "Bot secret",
          "X-RateLimit-Remaining": "4",
        },
        body: { message: "Missing Permissions", code: 50013 },
      },
    }));
    const response = await appWith(execute).request("/_internal/discord/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        version: 1,
        method: "GET",
        endpoint: "channels/123/messages",
        query: [["limit", "20"]],
        headers: {},
        body: null,
        timeoutMs: 30_000,
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      version: 1,
      status: 403,
      headers: { "x-ratelimit-remaining": "4" },
      body: { message: "Missing Permissions", code: 50013 },
    });
    expect(execute).toHaveBeenCalledWith({
      method: "GET",
      path: "/channels/123/messages",
      query: [["limit", "20"]],
      headers: {},
      body: null,
      timeoutMs: 30_000,
    });
  });

  it("does not expose a serialized Discord response above 16 MiB", async () => {
    const response = await appWith(async () => ({
      response: {
        status: 200,
        headers: {},
        body: "x".repeat(16 * 1024 * 1024),
      },
    })).request("/_internal/discord/auth");
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      version: 1,
      error: { type: "response_too_large" },
    });
  });

  describe("with two Discord bots", () => {
    const bot = (id: string, invoked: string[], connectionKind = "discord") => ({
      id,
      connectionKind,
      isUnlocked: () => true,
      act: {
        operations: () => [{ name: "discord.api.request" }],
        invoke: async () => {
          invoked.push(id);
          return { response: { status: 200, headers: {}, body: { id } } };
        },
      },
    });
    const twoBots = (invoked: string[]) =>
      discordCliRoutes(
        {
          connectionRegistry: {
            find: () => [bot("conn-1", invoked), bot("conn-2", invoked)],
          } as unknown as NonNullable<ApiDeps["connectionRegistry"]>,
          channelRecords: {
            byId: (id: string) =>
              ({
                "discord-2": { connectionKind: "discord", connectionId: "conn-2" },
                "telegram-1": { connectionKind: "telegram", connectionId: "conn-2" },
                "discord-3": { connectionKind: "discord", connectionId: "conn-gone" },
              })[id] as never,
          },
        },
        "127.0.0.1",
      );

    it.each([
      ["acts as the bot backing the named channel", "discord-2", "conn-2"],
      ["falls back to the first bot for a non-Discord channel", "telegram-1", "conn-1"],
      ["falls back to the first bot for an unknown channel", "discord-9", "conn-1"],
      ["falls back to the first bot without a channel", undefined, "conn-1"],
    ])("%s", async (_name, channel, expected) => {
      const invoked: string[] = [];
      const response = await twoBots(invoked).request("/_internal/discord/auth", {
        headers: channel ? { "x-rome-channel": channel } : {},
      });
      expect(response.status).toBe(200);
      expect(invoked).toEqual([expected]);
    });

    it("acts as Rome's own bot when it is the only one, and for its own channels", async () => {
      const invoked: string[] = [];
      const connections = {
        callTool: ({ service }: ToolCall) => {
          invoked.push(service);
          return Effect.succeed({
            content: [],
            structuredContent: { status: 200, headers: {}, data: null },
          });
        },
      };
      const app = bot("app-1", invoked, "discord_app");
      const routes = discordCliRoutes(
        {
          connections,
          connectionRegistry: {
            find: (kind: string) =>
              kind === "discord_app" ? [app] : kind === "discord" ? [bot("conn-1", invoked)] : [],
          } as unknown as NonNullable<ApiDeps["connectionRegistry"]>,
          channelRecords: {
            byId: (id: string) =>
              ({ "app-chat": { connectionKind: "discord_app", connectionId: "app-1" } })[
                id
              ] as never,
          },
        },
        "127.0.0.1",
      );
      await routes.request("/_internal/discord/auth", {
        headers: { "x-rome-channel": "app-chat" },
      });
      expect(invoked).toEqual(["discord"]);

      const response = await discordCliRoutes(
        {
          connections,
          connectionRegistry: {
            find: (kind: string) => (kind === "discord_app" ? [app] : []),
          } as unknown as NonNullable<ApiDeps["connectionRegistry"]>,
        },
        "127.0.0.1",
      ).request("/_internal/discord/auth");
      expect(response.status).toBe(200);
      expect(invoked).toEqual(["discord", "discord"]);
    });

    it("never acts as another bot for a Discord channel whose bot is gone", async () => {
      const invoked: string[] = [];
      const response = await twoBots(invoked).request("/_internal/discord/auth", {
        headers: { "x-rome-channel": "discord-3" },
      });
      // The other bots are never asked about, so the error names this one.
      expect(response.status).not.toBe(200);
      expect(await response.json()).toMatchObject({ error: { type: "not_authenticated" } });
      expect(invoked).toEqual([]);
    });

    it("reports a released Discord channel as not connected, even while another account is being added", async () => {
      const invoked: string[] = [];
      const response = await discordCliRoutes(
        {
          setupManager: {
            activeFor: (idOrKind: string, grant: string) =>
              idOrKind === "discord" && grant === "bot" ? "setup-1" : null,
          } as NonNullable<ApiDeps["setupManager"]>,
          connectionRegistry: {
            find: () => [bot("conn-1", invoked)],
          } as unknown as NonNullable<ApiDeps["connectionRegistry"]>,
          channelRecords: {
            byId: () => ({ connectionKind: "discord", connectionId: null }) as never,
          },
        },
        "127.0.0.1",
      ).request("/_internal/discord/auth", { headers: { "x-rome-channel": "discord-4" } });
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { type: "not_authenticated" } });
      expect(invoked).toEqual([]);
    });
  });

  // Through the bot's own tool to the Worker, which alone is a fake.
  describe("as Rome's own bot", () => {
    afterEach(() => {
      rs.unstubAllGlobals();
    });

    async function ask(
      answer: () => Response,
      { query = [], ...sent }: Partial<DiscordBrokerRequest> = {},
    ) {
      const urls: string[] = [];
      const bodies: unknown[] = [];
      rs.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
        urls.push(url.toString());
        bodies.push(init.body);
        return answer();
      });
      const { credential, name } = discordAppCase.account("first");
      const { adapter } = discordAppCase.descriptor();
      const client = adapter!.createClient("https://discord.romeos.io", credential, "c1");
      const routes = discordCliRoutes(
        {
          connections: new RomeConnections({
            events: NO_EVENTS,
            held: {
              all: () => [
                {
                  connectionId: "app-1",
                  kind: "discord_app",
                  service: discordAppCase.id,
                  label: "Discord",
                  account: name,
                  scopes: [],
                  tools: adapter!.tools("c1"),
                  callTool: (tool, args) => settled(client.callTool(tool, args)),
                },
              ],
              services: () => [],
            },
            claimApproval: async () => false,
            offersCard: () => false,
          }),
          connectionRegistry: {
            find: (kind: string) =>
              kind === "discord_app"
                ? [{ id: "app-1", connectionKind: kind, isUnlocked: () => true, act: {} }]
                : [],
          } as unknown as NonNullable<ApiDeps["connectionRegistry"]>,
        },
        "127.0.0.1",
      );
      const response = await routes.request("/_internal/discord/api", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          version: 1,
          method: "GET",
          endpoint: "/channels/4/messages",
          query,
          headers: {},
          body: null,
          timeoutMs: 5_000,
          ...sent,
        }),
      });
      return { urls, bodies, status: response.status, body: await response.json() };
    }

    it.each([
      ["needs_reconnect", "credential_rejected"],
      ["not_connected", "not_authenticated"],
    ] as const)("a bot that turns out %s is reported as %s", async (reason, type) => {
      const routes = discordCliRoutes(
        {
          connections: {
            callTool: () => Effect.fail(new NotRun({ reason, message: "refused" })),
          },
          connectionRegistry: {
            find: (kind: string) =>
              kind === "discord_app"
                ? [{ id: "app-1", connectionKind: kind, isUnlocked: () => true, act: {} }]
                : [],
          } as unknown as NonNullable<ApiDeps["connectionRegistry"]>,
        },
        "127.0.0.1",
      );
      const response = await routes.request("/_internal/discord/auth");
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { type } });
    });

    it("passes the call on, with its parameters in order, and Discord's answer back", async () => {
      const read = await ask(() => Response.json([{ id: "9" }]), {
        query: [
          ["tag", "a"],
          ["limit", "5"],
          ["tag", "b"],
        ],
      });
      expect(read.urls).toEqual([
        "https://discord.romeos.io/v1/discord/channels/4/messages?tag=a&limit=5&tag=b",
      ]);
      expect(read).toMatchObject({
        status: 200,
        body: { version: 1, status: 200, body: [{ id: "9" }] },
      });
    });

    it.each([
      ["hello"],
      [{ content: "hi" }],
    ])("sends the JSON value %j as that value", async (body) => {
      const { bodies } = await ask(() => Response.json({}), { method: "POST", body });
      expect(bodies.map((sent) => JSON.parse(String(sent)))).toEqual([body]);
    });

    it("passes an error of Discord's back as Discord gave it", async () => {
      const limited = await ask(() =>
        Response.json({ retry_after: 2 }, { status: 429, headers: { "retry-after": "2" } }),
      );
      expect(limited).toMatchObject({
        status: 200,
        body: { status: 429, headers: { "retry-after": "2" }, body: { retry_after: 2 } },
      });
    });

    it.each([
      [
        "credential_rejected",
        401,
        () => Response.json({ error: "invalid_token" }, { status: 401 }),
      ],
      ["timeout", 504, () => failing(new DOMException("timed out", "TimeoutError"))],
      ["network", 502, () => failing(new TypeError("terminated"))],
      ["network", 502, () => failing(new TypeError("failed", { cause: { code: "ENOTFOUND" } }))],
    ])("says %s with status %s", async (type, status, answer) => {
      expect(await ask(answer)).toMatchObject({ status, body: { version: 1, error: { type } } });
    });
  });
});

function failing(error: Error): never {
  throw error;
}
