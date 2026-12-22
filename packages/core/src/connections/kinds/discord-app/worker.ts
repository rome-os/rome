// The instance's half of Rome's own Discord bot: the calls it makes, with the
// instance's token, to the Discord gateway Worker that holds the bot, and to
// Rome Cloud for the link that adds the bot to a server. Contract: rome-cloud
// docs/discord-gateway.md.
//
// Posting, reacting and typing are Discord's own REST calls, made through the
// Worker's proxy (`/v1/discord/*`), which makes them as the bot in the servers
// and direct messages bound to this Rome only. What a call does is decided
// here, so a new Discord feature needs no change at the Worker. The `discord`
// CLI's calls go through the same proxy, as they are (`api`).

import { Cause, Effect, Result } from "effect";
import { DISCORD_BROKER_RESPONSE_LIMIT_BYTES } from "@rome/api-types/discord-broker";
import {
  filterConnectionApiResponseHeaders,
  isProtectedConnectionApiRequestHeader,
  type ConnectionApiRequest,
  type ConnectionApiResult,
} from "../../../apps/platform-requests.js";
import { cloudBearer } from "../../../instance/instance-identity.js";
import { getRomeCloudOrigin } from "../../../instance/rome-cloud-origin.js";
import { type RomeCloudRequest, romeCloudRequest } from "../../../instance/rome-cloud-request.js";
import {
  type DiscordAppError,
  type DiscordAppRefusal,
  DiscordAppRefused,
  DiscordAppUnreachable,
  isDiscordAppRefusal,
  refusal,
} from "./errors.js";

/** The Worker that holds Rome's Discord bot. Part of the product, so not
 *  configuration: there is one, for every Rome. */
const DISCORD_WORKER_ORIGIN = "https://discord.romeos.io";

const SNOWFLAKE = /^\d{1,20}$/;

/** Who a reply may mention: the people it names, never everyone or a role,
 *  and not the author of the message it answers by the reply alone. */
const REPLY_MENTIONS = { parse: ["users"], replied_user: false } as const;

interface DiscordAppConnected {
  botId: string;
  botUsername: string;
  depositKey: string;
}

interface DiscordAppBindings {
  /** `installationId` is the binding's own id, absent where the Worker gives none. */
  servers: Array<{
    serverId: string;
    serverName: string;
    createdAt: number;
    installationId?: string;
  }>;
  users: Array<{ userId: string; createdAt: number }>;
}

/** Stopping a call's fiber stops its request. */
export interface DiscordAppCloud {
  /** Turns the bot on for this instance, depositing into `depositUrl`.
   *  Idempotent: the deposit key stays the same across connects. */
  connect(depositUrl: string): Effect.Effect<DiscordAppConnected, DiscordAppError>;
  /** Turns the bot off for this instance: every binding goes, and the bot
   *  leaves servers no other instance uses. Idempotent. */
  disconnect(): Effect.Effect<void, DiscordAppError>;
  bindings(): Effect.Effect<DiscordAppBindings, DiscordAppError>;
  /** The servers the bot is in for this instance, as Discord shows them now:
   *  the Worker's proxy lists only this instance's. */
  servers(): Effect.Effect<
    Array<{ id: string; name: string; icon: string | null }>,
    DiscordAppError
  >;
  removeServer(
    serverId: string,
  ): Effect.Effect<{ removed: boolean; left: boolean }, DiscordAppError>;
  send(input: {
    channelId: string;
    content: string;
    replyTo?: string;
  }): Effect.Effect<{ id: string }, DiscordAppError>;
  /** The direct message channel between the bot and a Discord account whose
   *  direct messages come to this Rome. */
  openDirect(userId: string): Effect.Effect<string, DiscordAppError>;
  /** Shows the bot typing in a channel, for about ten seconds or until it posts. */
  typing(channelId: string): Effect.Effect<void, DiscordAppError>;
  /** Reacts to a message as the bot with a Unicode emoji. */
  react(input: {
    channelId: string;
    messageId: string;
    emoji: string;
  }): Effect.Effect<void, DiscordAppError>;
  /** Takes the bot's own reaction off a message. */
  unreact(input: {
    channelId: string;
    messageId: string;
    emoji: string;
  }): Effect.Effect<void, DiscordAppError>;
  /** The link that adds the bot to a server. `byAccountId` names the Rome
   *  Cloud account of the person who asked for it; only they may finish. */
  installUrl(byAccountId?: string): Effect.Effect<string, DiscordAppError>;
  /** The link one person opens to connect their own Discord account to this
   *  Rome. `personId` is this Rome's id for them, which comes back with the
   *  account; `byAccountId` names their Rome Cloud account, which alone may
   *  finish. */
  accountLinkUrl(input: {
    personId: string;
    byAccountId?: string;
  }): Effect.Effect<string, DiscordAppError>;
  /** Stops a Discord account's direct messages coming to this Rome. Answers
   *  whether they came here. */
  removeUser(userId: string): Effect.Effect<{ removed: boolean }, DiscordAppError>;
  /** One Discord REST call, as the `discord` CLI asks it, through the Worker's
   *  proxy. Discord's answer, or the proxy's refusal, comes back as it is. */
  api(request: ConnectionApiRequest): Effect.Effect<ConnectionApiResult, DiscordAppError>;
  /** One GET of Discord's REST API as the bot, through the Worker's proxy, as
   *  a history read asks it (discord-history.ts). */
  get(route: `/${string}`, query?: URLSearchParams): Effect.Effect<unknown, DiscordAppError>;
}

/** A server's icon on Discord's CDN, from its icon hash; null for none or for
 *  anything that is not a hash, so nothing else ends up in the URL. */
function serverIcon(serverId: string, hash: unknown): string | null {
  return typeof hash === "string" && /^(a_)?[0-9a-f]{32}$/.test(hash)
    ? `https://cdn.discordapp.com/icons/${serverId}/${hash}.png?size=96`
    : null;
}

/** One request, signed with this Rome's token. */
function request(
  options: Omit<RomeCloudRequest, "signal">,
): Effect.Effect<unknown, DiscordAppError> {
  return Effect.tryPromise({
    try: (signal) =>
      romeCloudRequest({ ...options, signal }, (code, _message, status) => refusal(code, status)),
    catch: (cause) =>
      isDiscordAppRefusal(cause)
        ? cause
        : new DiscordAppUnreachable({
            message: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
  });
}

/** An answer that does not say what was asked. */
const invalidResponse = () => refusal("invalid_response", 200);

function isString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** A Discord id, before it goes into a path. */
function snowflake(id: string): Effect.Effect<string, DiscordAppRefused> {
  return SNOWFLAKE.test(id)
    ? Effect.succeed(id)
    : Effect.fail(
        new DiscordAppRefused({
          code: "invalid_id",
          message: `"${id}" is not a Discord id`,
          status: 0,
        }),
      );
}

/** The bot's own reaction `emoji` on a message, as Discord's REST route. */
const reactionPath = Effect.fnUntraced(function* (input: {
  channelId: string;
  messageId: string;
  emoji: string;
}) {
  const channelId = yield* snowflake(input.channelId);
  const messageId = yield* snowflake(input.messageId);
  return `/v1/discord/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(input.emoji)}/@me`;
});

export function romeCloudDiscordApp(fetchImpl: typeof fetch = globalThis.fetch): DiscordAppCloud {
  const worker = (path: string, method: RomeCloudRequest["method"], body?: unknown) =>
    request({
      url: new URL(path, DISCORD_WORKER_ORIGIN),
      method,
      fetchImpl,
      ...(body === undefined ? {} : { body }),
    });

  // A Discord authorize link Rome Cloud signs for this instance.
  const discordLink = Effect.fn("DiscordAppCloud.discordLink")(function* (
    path: string,
    body?: Record<string, string>,
  ) {
    const origin = getRomeCloudOrigin();
    if (!origin) return yield* refusal("not_enrolled", 0);
    const data = (yield* request({
      url: new URL(path, origin),
      method: "POST",
      fetchImpl,
      ...(body ? { body } : {}),
    })) as { url?: unknown } | null;
    if (!isString(data?.url) || !data.url.startsWith("https://discord.com/")) {
      return yield* invalidResponse();
    }
    return data.url;
  });

  return {
    connect: Effect.fn("DiscordAppCloud.connect")(function* (depositUrl: string) {
      const data = (yield* worker("/v1/connect", "POST", { depositUrl })) as Record<
        string,
        unknown
      > | null;
      if (!isString(data?.botId) || !isString(data.depositKey)) {
        return yield* invalidResponse();
      }
      return {
        botId: data.botId,
        botUsername: isString(data.botUsername) ? data.botUsername : "Rome",
        depositKey: data.depositKey,
      };
    }),
    disconnect: () => worker("/v1/connect", "DELETE").pipe(Effect.asVoid),
    servers: Effect.fn("DiscordAppCloud.servers")(function* () {
      const data = yield* worker("/v1/discord/users/@me/guilds", "GET");
      return (Array.isArray(data) ? data : []).flatMap((row: Record<string, unknown>) =>
        isString(row?.id) && SNOWFLAKE.test(row.id)
          ? [
              {
                id: row.id,
                name: typeof row.name === "string" ? row.name : "",
                icon: serverIcon(row.id, row.icon),
              },
            ]
          : [],
      );
    }),
    bindings: Effect.fn("DiscordAppCloud.bindings")(function* () {
      const data = (yield* worker("/v1/bindings", "GET")) as {
        servers?: unknown;
        users?: unknown;
      } | null;
      // An answer without both lists says nothing of the bindings, so it is
      // refused rather than read as bound nowhere.
      if (!Array.isArray(data?.servers) || !Array.isArray(data?.users)) {
        return yield* invalidResponse();
      }
      const { servers, users } = data;
      const bindings = {
        servers: servers.flatMap((row: Record<string, unknown>) =>
          isString(row?.serverId)
            ? [
                {
                  serverId: row.serverId,
                  serverName: typeof row.serverName === "string" ? row.serverName : "",
                  createdAt: Number(row.createdAt) || 0,
                  ...(isString(row.installationId) ? { installationId: row.installationId } : {}),
                },
              ]
            : [],
        ),
        users: users.flatMap((row: Record<string, unknown>) =>
          isString(row?.userId)
            ? [{ userId: row.userId, createdAt: Number(row.createdAt) || 0 }]
            : [],
        ),
      };
      // Rows none of which can be read say nothing either: only lists that
      // are empty mean bound nowhere.
      const readNone = bindings.servers.length === 0 && bindings.users.length === 0;
      if (readNone && servers.length + users.length > 0) {
        return yield* invalidResponse();
      }
      return bindings;
    }),
    removeServer: Effect.fn("DiscordAppCloud.removeServer")(function* (serverId: string) {
      const data = (yield* worker(`/v1/bindings/${encodeURIComponent(serverId)}`, "DELETE")) as {
        removed?: unknown;
        left?: unknown;
      } | null;
      return { removed: data?.removed === true, left: data?.left === true };
    }),
    typing: Effect.fn("DiscordAppCloud.typing")(function* (channelId: string) {
      yield* worker(`/v1/discord/channels/${yield* snowflake(channelId)}/typing`, "POST");
    }),
    react: (input) =>
      reactionPath(input).pipe(
        Effect.flatMap((path) => worker(path, "PUT")),
        Effect.asVoid,
      ),
    unreact: (input) =>
      reactionPath(input).pipe(
        Effect.flatMap((path) => worker(path, "DELETE")),
        Effect.asVoid,
      ),
    openDirect: Effect.fn("DiscordAppCloud.openDirect")(function* (userId: string) {
      const data = (yield* worker("/v1/discord/users/@me/channels", "POST", {
        recipient_id: yield* snowflake(userId),
      })) as { id?: unknown } | null;
      if (!isString(data?.id) || !SNOWFLAKE.test(data.id)) {
        return yield* invalidResponse();
      }
      return data.id;
    }),
    send: Effect.fn("DiscordAppCloud.send")(function* ({ channelId, content, replyTo }) {
      const data = (yield* worker(
        `/v1/discord/channels/${yield* snowflake(channelId)}/messages`,
        "POST",
        {
          content,
          allowed_mentions: REPLY_MENTIONS,
          ...(replyTo
            ? {
                message_reference: {
                  message_id: yield* snowflake(replyTo),
                  fail_if_not_exists: false,
                },
              }
            : {}),
        },
      )) as { id?: unknown } | null;
      if (!isString(data?.id)) return yield* invalidResponse();
      return { id: data.id };
    }),
    removeUser: Effect.fn("DiscordAppCloud.removeUser")(function* (userId: string) {
      const data = (yield* worker(`/v1/bindings/users/${yield* snowflake(userId)}`, "DELETE")) as {
        removed?: unknown;
      } | null;
      return { removed: data?.removed === true };
    }),
    installUrl: (byAccountId) =>
      discordLink("/api/instance/discord/install-url", byAccountId ? { byAccountId } : undefined),
    accountLinkUrl: ({ personId, byAccountId }) =>
      discordLink("/api/instance/discord/link-url", {
        personId,
        ...(byAccountId ? { byAccountId } : {}),
      }),
    get: (route, query) => {
      const search = query?.toString();
      return worker(`/v1/discord${route}${search ? `?${search}` : ""}`, "GET");
    },
    api: Effect.fn("DiscordAppCloud.api")(function* (
      request: ConnectionApiRequest,
    ): Effect.fn.Return<ConnectionApiResult, DiscordAppRefusal> {
      const token = yield* Effect.promise(() => cloudBearer());
      if (!token) return yield* refusal("not_enrolled", 0);
      const url = new URL(`/v1/discord${request.path}`, DISCORD_WORKER_ORIGIN);
      for (const [name, value] of request.query) url.searchParams.append(name, value);
      const hasBody = request.body !== null && request.body !== undefined;
      const answer = yield* Effect.tryPromise(async (signal) => {
        const response = await fetchImpl(url, {
          method: request.method,
          headers: {
            ...Object.fromEntries(
              Object.entries(request.headers).filter(
                ([name]) => !isProtectedConnectionApiRequestHeader(name),
              ),
            ),
            Authorization: `Bearer ${token}`,
            "Cache-Control": "no-store",
            ...(hasBody ? { "Content-Type": "application/json" } : {}),
          },
          cache: "no-store",
          ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
          signal,
        });
        return { response, bytes: new Uint8Array(await response.arrayBuffer()) };
      }).pipe(Effect.timeout(request.timeoutMs), Effect.result);
      if (Result.isFailure(answer)) {
        return {
          error: Cause.isTimeoutError(answer.failure)
            ? { type: "timeout", message: "Discord did not answer in time." }
            : { type: "network", message: "Rome could not reach Discord's service." },
        };
      }
      const { response, bytes } = answer.success;
      if (bytes.byteLength > DISCORD_BROKER_RESPONSE_LIMIT_BYTES) {
        return {
          error: {
            type: "response_too_large",
            message: "Discord response exceeded the 16 MiB broker limit.",
          },
        };
      }
      const text = new TextDecoder().decode(bytes);
      let body: unknown = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      // The Worker refusing this Rome's token, not Discord refusing the bot.
      const error = (body as { error?: unknown } | null)?.error;
      if (response.status === 401 && typeof error === "string") {
        return yield* refusal(error, 401);
      }
      return {
        response: {
          status: response.status,
          headers: filterConnectionApiResponseHeaders(response.headers.entries()),
          body,
        },
      };
    }),
  };
}
