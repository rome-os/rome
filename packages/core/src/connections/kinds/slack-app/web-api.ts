// The Slack Web API calls Rome's own Slack app makes, sent to the Slack gateway
// Worker, which holds the workspace's bot token and makes the call at Slack
// for a workspace bound to this instance (rome-cloud docs/slack-gateway.md).
// The instance never holds the token. Each call is an Effect whose error
// names every way it can fail.

import { Context, Effect } from "effect";
import { FetchHttpClient, HttpBody, HttpClient, type HttpClientResponse } from "effect/http";
import { cloudBearer } from "../../../instance/instance-identity.js";
import {
  RomeCloudUnavailable,
  type SlackCallError,
  SlackCredentialRefused,
  type SlackReadError,
  SlackRefused,
  SlackUnreachable,
  romeCloudUnavailable,
  slackRefusal,
  tooSoon,
} from "./errors.js";
import { type SlackMember, type SlackWireMessage, slackPicture } from "./message.js";
import { type SlackReadGates, SlackWorkspaceGates } from "./read-gate.js";

const SLACK_API_TIMEOUT_MS = 15_000;
const SLACK_RATE_LIMIT_MAX_WAIT_MS = 30_000;

/** The Worker's header naming the workspace a call is made in. */
export const SLACK_TEAM_HEADER = "x-slack-team";

/** Every call names the workspace by its team id. Stopping a call's fiber
 *  stops its request. */
export interface SlackAppWebApi {
  postMessage(
    teamId: string,
    input: { channel: string; markdown: string; threadTs?: string },
  ): Effect.Effect<{ ts: string }, SlackCallError>;
  /** Posts a message in `channel` that only member `user` sees, as Slack's
   *  "Only visible to you", and Slack does not keep it. */
  postEphemeral(
    teamId: string,
    input: { channel: string; user: string; markdown: string; threadTs?: string },
  ): Effect.Effect<void, SlackCallError>;
  openDirectMessage(teamId: string, userId: string): Effect.Effect<string, SlackCallError>;
  /** Reacts to the message at `timestamp` with the emoji named `name`. A
   *  reaction already there counts as added. */
  addReaction(
    teamId: string,
    input: { channel: string; timestamp: string; name: string },
  ): Effect.Effect<void, SlackCallError>;
  /** Takes the bot's reaction named `name` off the message at `timestamp`.
   *  One that is not there counts as taken off. */
  removeReaction(
    teamId: string,
    input: { channel: string; timestamp: string; name: string },
  ): Effect.Effect<void, SlackCallError>;
  userName(teamId: string, userId: string): Effect.Effect<SlackMember, SlackReadError>;
  /** One page of a conversation's history, newest first: at most `limit`
   *  messages before `latest` (exclusive), or the newest. */
  conversationHistory(
    teamId: string,
    input: { channel: string; latest?: string; limit: number },
  ): Effect.Effect<{ messages: SlackWireMessage[]; hasMore: boolean }, SlackReadError>;
  /** One page of a thread's messages, oldest first, its root included: at
   *  most `limit` after `cursor`, or from the start. */
  conversationReplies(
    teamId: string,
    input: { channel: string; ts: string; cursor?: string; oldest?: string; limit: number },
  ): Effect.Effect<{ messages: SlackWireMessage[]; nextCursor?: string }, SlackReadError>;
  /** One page of the channels the app is a member of, public and private. */
  memberChannels(
    teamId: string,
    input: { cursor?: string; limit: number },
  ): Effect.Effect<{ channels: SlackChannel[]; nextCursor?: string }, SlackReadError>;
}

/** The client of Slack's Web API for every workspace. It keeps the turns their
 *  reads take, since a workspace's chats and its account's tools share them. */
export interface SlackAppClient extends SlackAppWebApi {
  readGates(teamId: string): SlackReadGates;
}

/** A channel the app is a member of, as Slack names it. */
export interface SlackChannel {
  id: string;
  name: string;
  isPrivate: boolean;
}

/** How long Slack asked Rome to wait, at least a second. */
function retryAfterMs(response: HttpClientResponse.HttpClientResponse): number {
  const seconds = Number(response.headers["retry-after"] ?? "1");
  return Math.max(1_000, Number.isFinite(seconds) ? seconds * 1_000 : 1_000);
}

/** A refusal the Worker made itself, as the connection reads it. A workspace
 *  no longer bound to this instance is a credential Rome no longer holds; an
 *  instance token the Worker did not take is this Rome's link to Rome Cloud. */
function workerRefusal(
  status: number,
  error: string | undefined,
): SlackCredentialRefused | SlackRefused | RomeCloudUnavailable {
  if (status === 401) return romeCloudUnavailable();
  if (error === "not_bound") {
    return new SlackCredentialRefused({
      code: "app_uninstalled",
      message: "Rome Cloud no longer holds this Slack workspace for this Rome.",
    });
  }
  return slackRefusal(error ?? `http_${status}`, `Rome's Slack service answered ${status}.`);
}

/** The calls in one workspace: each of {@link SlackAppWebApi}'s, its team id
 *  given. */
export type SlackWorkspaceApi = {
  readonly [K in keyof SlackAppWebApi]: SlackAppWebApi[K] extends (
    teamId: string,
    ...args: infer P
  ) => infer R
    ? (...args: P) => R
    : never;
};

/** `api`'s calls in workspace `teamId`. */
export function inWorkspace(api: SlackAppWebApi, teamId: string): SlackWorkspaceApi {
  const bound = (Object.keys(api) as Array<keyof SlackAppWebApi>).map((method) => [
    method,
    (...args: unknown[]) => (api[method] as (...all: unknown[]) => unknown)(teamId, ...args),
  ]);
  return Object.fromEntries(bound) as SlackWorkspaceApi;
}

/** Slack's Web API in the workspace a connection serves. */
export class SlackWorkspace extends Context.Service<SlackWorkspace, SlackWorkspaceApi>()(
  "SlackWorkspace",
) {}

/** Requests go out on `fetch`. */
const fetchHttpClient = Effect.runSync(
  Effect.service(HttpClient.HttpClient).pipe(Effect.provide(FetchHttpClient.layer)),
);

interface SlackApiResponse {
  ok?: boolean;
  error?: string;
  [key: string]: unknown;
}

/** The Worker's answer to one request, its body read. */
interface Answer {
  status: number;
  retryAfterMs: number;
  body: SlackApiResponse | null;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function booleanField<K extends string>(key: K, value: unknown): { [P in K]?: boolean } {
  return (typeof value === "boolean" ? { [key]: value } : {}) as { [P in K]?: boolean };
}

function wireMessages(value: unknown): SlackWireMessage[] {
  return (Array.isArray(value) ? value : []).filter(
    (message): message is SlackWireMessage =>
      typeof message === "object" &&
      message !== null &&
      typeof (message as { ts?: unknown }).ts === "string",
  );
}

function nextCursorOf(body: SlackApiResponse): { nextCursor?: string } {
  const nextCursor = stringField(
    (body.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor,
  );
  return nextCursor ? { nextCursor } : {};
}

/**
 * A Slack Web API client that sends each call to the Slack gateway Worker at
 * `workerOrigin`, such as `https://slack.romeos.io`, over `http`, signed
 * with `bearer`. They default to `fetch` and the instance's token.
 */
export function createSlackAppWebApi(
  workerOrigin: string,
  {
    http = fetchHttpClient,
    bearer = cloudBearer,
  }: { http?: HttpClient.HttpClient; bearer?: () => Promise<string | null> } = {},
): SlackAppClient {
  const origin = new URL(workerOrigin).origin;
  const client = HttpClient.withScope(http);

  const send = Effect.fn("SlackWebApi.send")(function* (
    teamId: string,
    method: string,
    args: Record<string, unknown>,
  ) {
    const token = yield* Effect.promise(bearer);
    if (!token) return yield* romeCloudUnavailable();
    return yield* Effect.gen(function* () {
      const response = yield* client.post(`${origin}/v1/slack/${method}`, {
        headers: { authorization: `Bearer ${token}`, [SLACK_TEAM_HEADER]: teamId },
        body: HttpBody.jsonUnsafe(args),
      });
      // A wait Slack asks for is in the headers: the body is let go unread.
      const body =
        response.status === 429
          ? null
          : yield* response.json.pipe(Effect.orElseSucceed(() => null));
      const answer: Answer = {
        status: response.status,
        retryAfterMs: retryAfterMs(response),
        body: body as SlackApiResponse | null,
      };
      return answer;
    }).pipe(
      // The scope lets go of the response however the request ends, and the
      // deadline covers reading its body.
      Effect.scoped,
      Effect.timeout(SLACK_API_TIMEOUT_MS),
      Effect.mapError(
        (cause) =>
          new SlackUnreachable({
            message: `Rome's Slack service did not answer (${cause.message}).`,
            cause,
          }),
      ),
    );
  });

  const read = Effect.fn("SlackWebApi.read")(function* ({ status, body }: Answer) {
    if (status < 200 || status >= 300) {
      if (status === 429) return yield* slackRefusal("ratelimited");
      // Slack may have done what it was asked before the failure, whatever
      // the body calls it.
      if (status >= 500) return yield* workerRefusal(status, undefined);
      return yield* workerRefusal(status, typeof body?.error === "string" ? body.error : undefined);
    }
    if (typeof body?.ok !== "boolean")
      return yield* slackRefusal("unreadable_answer", "Slack's answer could not be read.");
    if (!body.ok) return yield* slackRefusal(body.error ?? "unknown_error");
    return body;
  });

  /** A call that changes something: one wait Slack asks for is waited out. */
  const call = Effect.fn("SlackWebApi.call")(function* (
    teamId: string,
    method: string,
    args: Record<string, unknown>,
  ) {
    const response = yield* send(teamId, method, args);
    if (response.status !== 429) return yield* read(response);
    const waitMs = response.retryAfterMs;
    if (waitMs > SLACK_RATE_LIMIT_MAX_WAIT_MS) {
      return yield* slackRefusal("ratelimited", `Slack asked Rome to wait ${waitMs}ms.`);
    }
    yield* Effect.sleep(waitMs);
    return yield* read(yield* send(teamId, method, args));
  });

  /** A read: the read gate waits out a refusal as too soon, within the
   *  read's limit. */
  const get = Effect.fn("SlackWebApi.get")(function* (
    teamId: string,
    method: string,
    args: Record<string, string>,
  ) {
    const response = yield* send(teamId, method, args);
    if (response.status === 429) return yield* tooSoon(response.retryAfterMs);
    return yield* read(response);
  });

  /** A refusal with `code` counts as done. */
  const doneOn =
    (code: string) =>
    <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
      Effect.catchIf(
        effect,
        (error) => error instanceof SlackRefused && error.code === code,
        () => Effect.void,
      );

  const gates = new SlackWorkspaceGates();

  return {
    readGates: (teamId) => gates.of(teamId),
    postMessage: (teamId, input) =>
      call(teamId, "chat.postMessage", {
        channel: input.channel,
        markdown_text: input.markdown,
        ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
      }).pipe(
        Effect.flatMap((result) => {
          const ts = stringField(result.ts);
          return ts ? Effect.succeed({ ts }) : Effect.fail(slackRefusal("missing_message_id"));
        }),
      ),
    postEphemeral: (teamId, input) =>
      call(teamId, "chat.postEphemeral", {
        channel: input.channel,
        user: input.user,
        markdown_text: input.markdown,
        ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
      }).pipe(Effect.asVoid),
    addReaction: (teamId, input) =>
      call(teamId, "reactions.add", input).pipe(Effect.asVoid, doneOn("already_reacted")),
    removeReaction: (teamId, input) =>
      call(teamId, "reactions.remove", input).pipe(Effect.asVoid, doneOn("no_reaction")),
    openDirectMessage: (teamId, userId) =>
      call(teamId, "conversations.open", { users: userId }).pipe(
        Effect.flatMap((result) => {
          const id = stringField((result.channel as { id?: unknown } | undefined)?.id);
          return id
            ? Effect.succeed(id)
            : Effect.fail(slackRefusal("missing_channel", "Slack did not open a direct message."));
        }),
      ),
    userName: (teamId, userId) =>
      get(teamId, "users.info", { user: userId }).pipe(
        Effect.map((body) => {
          const user = body.user as
            | {
                name?: unknown;
                real_name?: unknown;
                team_id?: unknown;
                enterprise_user?: { teams?: unknown };
                profile?: { display_name?: unknown; image_72?: unknown };
                is_restricted?: unknown;
                is_ultra_restricted?: unknown;
                is_bot?: unknown;
                deleted?: unknown;
              }
            | undefined;
          // A guest when either mark says so, and not a guest only when both
          // say not: a half-known answer is no proof of a full member.
          const marks = [user?.is_restricted, user?.is_ultra_restricted];
          const guest = marks.includes(true)
            ? true
            : marks.every((mark) => mark === false)
              ? false
              : undefined;
          return {
            displayName: stringField(user?.profile?.display_name) ?? stringField(user?.real_name),
            username: stringField(user?.name),
            avatarUrl: slackPicture(user?.profile?.image_72) ?? undefined,
            teamId: stringField(user?.team_id),
            ...(Array.isArray(user?.enterprise_user?.teams)
              ? {
                  teams: user.enterprise_user.teams.filter(
                    (team): team is string => typeof team === "string",
                  ),
                }
              : {}),
            ...(guest === undefined ? {} : { guest }),
            ...booleanField("bot", user?.is_bot),
            ...booleanField("deleted", user?.deleted),
          };
        }),
      ),
    conversationHistory: (teamId, input) =>
      get(teamId, "conversations.history", {
        channel: input.channel,
        limit: String(input.limit),
        ...(input.latest ? { latest: input.latest } : {}),
      }).pipe(
        Effect.map((body) => ({
          messages: wireMessages(body.messages),
          hasMore: body.has_more === true,
        })),
      ),
    conversationReplies: (teamId, input) =>
      get(teamId, "conversations.replies", {
        channel: input.channel,
        ts: input.ts,
        limit: String(input.limit),
        ...(input.cursor ? { cursor: input.cursor } : {}),
        ...(input.oldest ? { oldest: input.oldest } : {}),
      }).pipe(
        Effect.map((body) => ({ messages: wireMessages(body.messages), ...nextCursorOf(body) })),
      ),
    memberChannels: (teamId, input) =>
      get(teamId, "users.conversations", {
        types: "public_channel,private_channel",
        exclude_archived: "true",
        limit: String(input.limit),
        ...(input.cursor ? { cursor: input.cursor } : {}),
      }).pipe(
        Effect.map((body) => {
          const channels: SlackChannel[] = [];
          for (const each of Array.isArray(body.channels) ? body.channels : []) {
            const channel = each as { id?: unknown; name?: unknown; is_private?: unknown };
            const id = stringField(channel.id);
            const name = stringField(channel.name);
            if (id && name) channels.push({ id, name, isPrivate: channel.is_private === true });
          }
          return { channels, ...nextCursorOf(body) };
        }),
      ),
  };
}
