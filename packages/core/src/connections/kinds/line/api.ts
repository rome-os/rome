// The LINE Messaging API, as one LINE Official Account's bot reaches it. The
// account's id and secret mint short-lived access tokens on demand, so no
// long-lived token is ever stored.
// Reference: https://developers.line.biz/en/reference/messaging-api/

import { Clock, Effect, Option } from "effect";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import {
  isAttachmentTooLargeError,
  readAttachmentResponseBody,
} from "../../inbound/attachment-files.js";
import {
  type LineError,
  LineCredentialRefused,
  LineRefused,
  LineUnreachable,
  refusal,
} from "./errors.js";

const API = "https://api.line.me";
const DATA_API = "https://api-data.line.me";

/** Where the API and the files people send are, at LINE or at a fake LINE
 *  that serves both from `apiUrl`. */
function hostsOf(apiUrl: string | undefined): { api: string; data: string } {
  if (!apiUrl) return { api: API, data: DATA_API };
  const origin = new URL(apiUrl).origin;
  return origin === API ? { api: API, data: DATA_API } : { api: origin, data: origin };
}

/** A token is minted again this long before LINE says it expires. */
const TOKEN_MARGIN_MS = 60_000;

/** How long fetching a file a user sent may take, its body included. */
const CONTENT_TIMEOUT_MS = 120_000;
/** How long a call may take, the token it needs and its body included. */
const CALL_TIMEOUT_MS = 15_000;

const TOKEN_PATH = "/oauth2/v3/token";

/** The bot as LINE describes it (`GET /v2/bot/info`). */
export interface LineBotInfo {
  userId: string;
  basicId: string;
  displayName: string;
  /** `bot` while the account answers through its webhook, `chat` while its
   *  owner answers by hand in the LINE Official Account Manager. */
  chatMode?: string;
}

/** Where LINE sends the account's events, and whether it sends them. */
export interface LineWebhookEndpoint {
  endpoint: string;
  active: boolean;
}

/** A message the bot sends. Rome sends text only. */
export interface LineOutgoing {
  type: "text";
  text: string;
  quoteToken?: string;
}

/** The ids LINE gave the messages a reply or push sent. */
export interface LineSent {
  sentMessages?: { id: string; quoteToken?: string }[];
}

export interface LineCredentials {
  channelId: string;
  channelSecret: string;
}

/** The LINE Messaging API, as one account's bot calls it. */
export interface LineApi {
  botInfo(): Effect.Effect<LineBotInfo, LineError>;
  /** Null while LINE holds no endpoint for the account. */
  webhookEndpoint(): Effect.Effect<LineWebhookEndpoint | null, LineError>;
  setWebhookEndpoint(endpoint: string): Effect.Effect<void, LineError>;
  /** Has LINE send a test event to the endpoint, and says whether it arrived. */
  testWebhook(): Effect.Effect<{ success: boolean; reason?: string }, LineError>;
  reply(replyToken: string, messages: LineOutgoing[]): Effect.Effect<LineSent, LineError>;
  /** Sends to a user, group or room. `retryKey`, a UUID, makes a repeat of
   *  the same push a no-op at LINE: a retry after a lost answer never sends
   *  twice, and answers with the messages the first push sent. */
  push(to: string, messages: LineOutgoing[], retryKey: string): Effect.Effect<LineSent, LineError>;
  /** Shows the user that the bot is writing. LINE shows it in one-to-one
   *  chats only, and stops it when a message arrives. */
  showLoading(userId: string): Effect.Effect<void, LineError>;
  /** The file a user sent, as LINE holds it, or "too-large" when it is past
   *  what Rome keeps. The time limit covers reading the body, so it allows
   *  for a large video. A video or audio file LINE is still preparing (202)
   *  is refused like a missing one. */
  content(messageId: string): Effect.Effect<LineContent | "too-large", LineError>;
}

export interface LineContent {
  data: Buffer;
  mimeType: string | undefined;
}

const fetchHttpClient = Effect.runSync(
  Effect.service(HttpClient.HttpClient).pipe(Effect.provide(FetchHttpClient.layer)),
);

/** The API for the account with `credentials`. Its access tokens are minted
 *  on demand and kept only in memory. `http` and `apiUrl` let a test or a
 *  fake LINE stand in. */
export function lineApi(
  credentials: LineCredentials,
  { http = fetchHttpClient, apiUrl }: { http?: HttpClient.HttpClient; apiUrl?: string } = {},
): LineApi {
  const hosts = hostsOf(apiUrl);
  let token: { value: string; expiresAt: number } | null = null;

  /** `effect` within `ms`; a failure that is not LINE's answer reads as LINE
   *  out of reach. */
  const limited = <A>(effect: Effect.Effect<A, unknown>, ms: number) =>
    effect.pipe(
      Effect.timeout(ms),
      Effect.mapError(
        (cause): LineError =>
          cause instanceof LineCredentialRefused || cause instanceof LineRefused
            ? cause
            : new LineUnreachable({ message: `LINE did not answer (${describe(cause)}).`, cause }),
      ),
    );

  /** A stateless access token: 15 minutes, any number of them, none stored. */
  const accessToken = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (token && token.expiresAt - TOKEN_MARGIN_MS > now) return token.value;
    const response = yield* http.post(`${hosts.api}${TOKEN_PATH}`, {
      body: HttpBody.urlParams({
        grant_type: "client_credentials",
        client_id: credentials.channelId,
        client_secret: credentials.channelSecret,
      }),
    });
    const text = yield* response.text;
    if (!ok(response.status)) return yield* Effect.fail(refusal(response.status, TOKEN_PATH, text));
    const issued = yield* parsed<{ access_token: string; expires_in: number }>(text);
    token = { value: issued.access_token, expiresAt: now + issued.expires_in * 1000 };
    return issued.access_token;
  });

  const call = <A>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Effect.Effect<A, LineError> =>
    limited(
      Effect.gen(function* () {
        const authorization = `Bearer ${yield* accessToken}`;
        const response = yield* http.execute(
          HttpClientRequest.make(method)(`${hosts.api}${path}`, {
            headers: { Authorization: authorization, ...headers },
            ...(body === undefined ? {} : { body: HttpBody.jsonUnsafe(body) }),
          }),
        );
        const text = yield* response.text;
        if (!ok(response.status)) {
          // The minted token lapsed early or was refused: mint a fresh one next time.
          if (response.status === 401) token = null;
          return yield* Effect.fail(refusal(response.status, path, text));
        }
        return yield* parsed<A>(text || "{}");
      }),
      CALL_TIMEOUT_MS,
    );

  /** Answers LINE's error `status` with `fallback(error)`. */
  const onStatus =
    <B>(status: number, fallback: (error: LineRefused) => B) =>
    <A>(effect: Effect.Effect<A, LineError>): Effect.Effect<A | B, LineError> =>
      Effect.catchIf(
        effect,
        (error): error is LineRefused => error instanceof LineRefused && error.status === status,
        (error) => Effect.succeed(fallback(error)),
      );

  return {
    botInfo: () => call<LineBotInfo>("GET", "/v2/bot/info"),
    webhookEndpoint: () =>
      call<LineWebhookEndpoint>("GET", "/v2/bot/channel/webhook/endpoint").pipe(
        onStatus(404, () => null),
      ),
    setWebhookEndpoint: (endpoint) =>
      Effect.asVoid(call("PUT", "/v2/bot/channel/webhook/endpoint", { endpoint })),
    testWebhook: () => call("POST", "/v2/bot/channel/webhook/test", {}),
    reply: (replyToken, messages) =>
      call<LineSent>("POST", "/v2/bot/message/reply", { replyToken, messages }),
    push: (to, messages, retryKey) =>
      call<LineSent>(
        "POST",
        "/v2/bot/message/push",
        { to, messages },
        { "X-Line-Retry-Key": retryKey },
      ).pipe(
        // LINE took this key already: 409, with what that push sent.
        onStatus(409, (error) => error.body),
        Effect.flatMap((sent) =>
          typeof sent === "string"
            ? limited(parsed<LineSent>(sent || "{}"), CALL_TIMEOUT_MS)
            : Effect.succeed(sent),
        ),
      ),
    showLoading: (userId) =>
      Effect.asVoid(
        call("POST", "/v2/bot/chat/loading/start", { chatId: userId, loadingSeconds: 20 }),
      ),
    content: (messageId) =>
      Effect.gen(function* () {
        // The token has a call's time; the file's own time starts once it is minted.
        const authorization = `Bearer ${yield* limited(accessToken, CALL_TIMEOUT_MS)}`;
        return yield* limited(download(messageId, authorization), CONTENT_TIMEOUT_MS);
      }),
  };

  function download(messageId: string, authorization: string) {
    return Effect.gen(function* () {
      // The scope keeps the body open while it is read, and lets go of it
      // however the read ends.
      const response = yield* HttpClient.withScope(http).get(
        `${hosts.data}/v2/bot/message/${messageId}/content`,
        { headers: { Authorization: authorization } },
      );
      if (response.status !== 200) {
        const text = yield* response.text;
        return yield* Effect.fail(refusal(response.status, "/v2/bot/message/content", text));
      }
      const web = Option.getOrThrow(HttpClientResponse.toWeb(response));
      const data = yield* Effect.tryPromise(() => readAttachmentResponseBody(web)).pipe(
        Effect.catchIf(
          (error) => isAttachmentTooLargeError(error.cause),
          () => Effect.succeed(null),
        ),
      );
      if (!data) return "too-large" as const;
      return { data, mimeType: response.headers["content-type"] } satisfies LineContent;
    }).pipe(Effect.scoped);
  }
}

/** `text` read as JSON; an answer that is not JSON fails like no answer. */
function parsed<A>(text: string): Effect.Effect<A, unknown> {
  return Effect.try({ try: () => JSON.parse(text) as A, catch: (cause) => cause });
}

function ok(status: number): boolean {
  return status >= 200 && status < 300;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
