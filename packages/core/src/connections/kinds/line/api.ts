// The LINE Messaging API, as one LINE Official Account's bot reaches it. The
// account's id and secret mint short-lived access tokens on demand, so no
// long-lived token is ever stored.
// Reference: https://developers.line.biz/en/reference/messaging-api/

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
const CALL_TIMEOUT_MS = 15_000;

/** A call ends at its own time limit, or sooner when the caller's signal aborts. */
function limited(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** LINE answered a call with an error status. */
export class LineApiError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    readonly body: string,
  ) {
    super(`LINE refused ${path} (${status}): ${body.slice(0, 300)}`);
    this.name = "LineApiError";
  }
}

/** Whether LINE refused the account's id and secret or a token minted from them. */
export function isLineCredentialError(error: unknown): boolean {
  return (
    error instanceof LineApiError &&
    (error.status === 401 || (error.path === "/oauth2/v3/token" && error.status === 400))
  );
}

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

export class LineApi {
  private token: { value: string; expiresAt: number } | null = null;
  private readonly hosts: { api: string; data: string };

  constructor(
    private readonly credentials: LineCredentials,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    apiUrl?: string,
  ) {
    this.hosts = hostsOf(apiUrl);
  }

  botInfo(signal?: AbortSignal): Promise<LineBotInfo> {
    return this.call("GET", "/v2/bot/info", undefined, { signal }) as Promise<LineBotInfo>;
  }

  async webhookEndpoint(signal?: AbortSignal): Promise<LineWebhookEndpoint | null> {
    try {
      return (await this.call("GET", "/v2/bot/channel/webhook/endpoint", undefined, {
        signal,
      })) as LineWebhookEndpoint;
    } catch (error) {
      if (error instanceof LineApiError && error.status === 404) return null;
      throw error;
    }
  }

  async setWebhookEndpoint(endpoint: string, signal?: AbortSignal): Promise<void> {
    await this.call("PUT", "/v2/bot/channel/webhook/endpoint", { endpoint }, { signal });
  }

  /** Has LINE send a test event to the endpoint, and says whether it arrived. */
  async testWebhook(signal?: AbortSignal): Promise<{ success: boolean; reason?: string }> {
    return (await this.call("POST", "/v2/bot/channel/webhook/test", {}, { signal })) as {
      success: boolean;
      reason?: string;
    };
  }

  /** This month's push allowance and what is spent of it. `limit` is null on a
   *  plan with no cap. */
  async pushQuota(signal?: AbortSignal): Promise<{ limit: number | null; used: number }> {
    const quota = (await this.call("GET", "/v2/bot/message/quota", undefined, { signal })) as {
      type: "none" | "limited";
      value?: number;
    };
    const used = (await this.call("GET", "/v2/bot/message/quota/consumption", undefined, {
      signal,
    })) as { totalUsage: number };
    return {
      limit: quota.type === "limited" ? (quota.value ?? 0) : null,
      used: used.totalUsage,
    };
  }

  reply(replyToken: string, messages: LineOutgoing[]): Promise<LineSent> {
    return this.call("POST", "/v2/bot/message/reply", {
      replyToken,
      messages,
    }) as Promise<LineSent>;
  }

  /** Sends to a user, group or room. `retryKey`, a UUID, makes a repeat of
   *  the same push a no-op at LINE: a retry after a lost answer never sends
   *  twice, and resolves with the messages the first push sent. */
  async push(to: string, messages: LineOutgoing[], retryKey: string): Promise<LineSent> {
    try {
      return (await this.call(
        "POST",
        "/v2/bot/message/push",
        { to, messages },
        { headers: { "X-Line-Retry-Key": retryKey } },
      )) as LineSent;
    } catch (error) {
      // LINE took this key already: 409, with what that push sent.
      if (error instanceof LineApiError && error.status === 409) {
        return JSON.parse(error.body || "{}") as LineSent;
      }
      throw error;
    }
  }

  /** The name a user shows, as seen from the chat the bot met them in. */
  async displayName(chatId: string, userId: string): Promise<string | undefined> {
    const path = chatId.startsWith("C")
      ? `/v2/bot/group/${chatId}/member/${userId}`
      : chatId.startsWith("R")
        ? `/v2/bot/room/${chatId}/member/${userId}`
        : `/v2/bot/profile/${userId}`;
    const profile = (await this.call("GET", path)) as { displayName?: string };
    return profile.displayName || undefined;
  }

  /** A group's name. */
  async groupName(groupId: string): Promise<string | undefined> {
    const summary = (await this.call("GET", `/v2/bot/group/${groupId}/summary`)) as {
      groupName?: string;
    };
    return summary.groupName || undefined;
  }

  /** Shows the user that the bot is writing. LINE shows it in one-to-one
   *  chats only, and stops it when a message arrives. */
  async showLoading(userId: string): Promise<void> {
    await this.call("POST", "/v2/bot/chat/loading/start", { chatId: userId, loadingSeconds: 20 });
  }

  /** The file a user sent, as LINE holds it. The time limit covers reading
   *  the body, so it allows for a large video. A video or audio file LINE is
   *  still preparing (202) is refused like a missing one. */
  async content(messageId: string): Promise<Response> {
    const response = await this.fetchFn(`${this.hosts.data}/v2/bot/message/${messageId}/content`, {
      headers: { Authorization: `Bearer ${await this.accessToken()}` },
      signal: AbortSignal.timeout(CONTENT_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      throw new LineApiError(response.status, "/v2/bot/message/content", await response.text());
    }
    return response;
  }

  /** A stateless access token: 15 minutes, any number of them, none stored. */
  private async accessToken(signal?: AbortSignal): Promise<string> {
    if (this.token && this.token.expiresAt - TOKEN_MARGIN_MS > this.now()) return this.token.value;
    const path = "/oauth2/v3/token";
    const response = await this.fetchFn(`${this.hosts.api}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.credentials.channelId,
        client_secret: this.credentials.channelSecret,
      }),
      signal: limited(signal),
    });
    const text = await response.text();
    if (!response.ok) throw new LineApiError(response.status, path, text);
    const issued = JSON.parse(text) as { access_token: string; expires_in: number };
    this.token = { value: issued.access_token, expiresAt: this.now() + issued.expires_in * 1000 };
    return issued.access_token;
  }

  private async call(
    method: string,
    path: string,
    body?: unknown,
    options: { signal?: AbortSignal; headers?: Record<string, string> } = {},
  ): Promise<unknown> {
    const signal = limited(options.signal);
    const response = await this.fetchFn(`${this.hosts.api}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await this.accessToken(signal)}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...options.headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal,
    });
    const text = await response.text();
    if (!response.ok) {
      // The minted token lapsed early or was refused: mint a fresh one next time.
      if (response.status === 401) this.token = null;
      throw new LineApiError(response.status, path, text);
    }
    return text ? JSON.parse(text) : {};
  }
}
