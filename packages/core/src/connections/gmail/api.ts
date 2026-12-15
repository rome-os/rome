import { z } from "zod";
import { CredentialRejected } from "../errors.js";
import type { Actor, Credential, SecretRecord } from "../types.js";

const queryValue = z.union([z.string(), z.number(), z.boolean()]);
// Gmail repeats these parameters for several values (`metadataHeaders=From&
// metadataHeaders=Subject`), so each takes a list too; a comma-joined string
// would name one header that does not exist.
const repeatedValue = z.union([queryValue, z.array(z.string())]);
export const gmailReadQuerySchema = z.strictObject({
  q: queryValue.optional(),
  pageToken: queryValue.optional(),
  maxResults: queryValue.optional(),
  labelIds: repeatedValue.optional(),
  format: queryValue.optional(),
  metadataHeaders: repeatedValue.optional(),
  includeSpamTrash: queryValue.optional(),
  fields: queryValue.optional(),
  // users.history.list: what changed since a history id.
  startHistoryId: queryValue.optional(),
  historyTypes: repeatedValue.optional(),
  labelId: queryValue.optional(),
});
export const gmailReadSchema = z
  .object({
    path: z
      .string()
      .regex(
        /^\/gmail\/v1\/users\/me\/(?:profile|history|(?:messages|threads)(?:\/(?!send$|import$|batchModify$|batchDelete$)[a-zA-Z0-9_-]+)?)$/,
      ),
    query: gmailReadQuerySchema.optional(),
    method: z.literal("GET").optional(),
    host: z.enum(["gmail.googleapis.com", "www.googleapis.com"]).optional(),
    body: z.never().optional(),
    headers: z.never().optional(),
  })
  .strict();

const email = z.email().regex(/^[^\s<>(),;:\\"\r\n]+@[^\s<>(),;:\\"\r\n]+$/);
const headerLine = z
  .string()
  .max(998)
  .refine((value) => !/[\r\n\x00-\x1f\x7f]/.test(value));
export const gmailSendSchema = z
  .object({
    connectionId: z.string().min(1),
    from: email,
    to: z.array(email).min(1).max(50),
    subject: headerLine,
    body: z.string().max(1_000_000),
    inReplyTo: headerLine.regex(/^<[^<>\s]+>$/).optional(),
    threadId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
  })
  .strict();
export type GmailSendInput = z.infer<typeof gmailSendSchema>;

/**
 * Asking Gmail to announce this mailbox's new inbox mail through Rome Cloud's
 * Google gateway. The gateway reads the profile once with this connection's
 * token to learn whose mailbox it is and names the Pub/Sub topic; Gmail's
 * `users.watch` then publishes to it. A dry run asks the gateway only.
 */
export const gmailWatchSchema = z
  .object({
    gatewayUrl: z.url(),
    /** This instance's Rome Cloud token, which the gateway checks. */
    instanceToken: z.string().min(1),
    depositUrl: z.url().optional(),
    depositSecret: z.string().min(32).optional(),
    dryRun: z.boolean().optional(),
  })
  .strict();
export type GmailWatchInput = z.infer<typeof gmailWatchSchema>;

/** What a watch answers: the gateway's refusal as it came, or the watch made. */
export type GmailWatchResult =
  | { ok: false; status: number; body: Record<string, unknown> | null }
  | {
      ok: true;
      emailAddress: string;
      topicName: string;
      /** Gmail's history id when the watch began. Absent on a dry run. */
      historyId?: string;
      /** When Gmail stops announcing unless the watch is renewed, in epoch ms. */
      expiration?: string;
    };

export interface GmailResponse {
  status: number;
  data: unknown;
  headers: Record<string, string>;
}

/** Build only the plain-text message shown on the approval card; no caller MIME or hidden recipients. */
export function gmailRawMessage(input: GmailSendInput): string {
  const body =
    Buffer.from(input.body, "utf8")
      .toString("base64")
      .match(/.{1,76}/g)
      ?.join("\r\n") ?? "";
  const subject =
    input.subject
      .match(/.{1,10}/gsu)
      ?.map((part) => `=?UTF-8?B?${Buffer.from(part, "utf8").toString("base64")}?=`)
      .join("\r\n ") ?? "";
  return Buffer.from(
    [
      `From: ${input.from}`,
      `To: ${input.to.join(",\r\n ")}`,
      `Subject: ${subject}`,
      ...(input.inReplyTo
        ? [`In-Reply-To: ${input.inReplyTo}`, `References: ${input.inReplyTo}`]
        : []),
      "MIME-Version: 1.0",
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      body,
    ].join("\r\n"),
    "utf8",
  ).toString("base64url");
}

/** A Core-only Actor: no appAccess, no token file, and no general-purpose authenticated proxy. */
export function createGmailActor(credential: Credential): Actor {
  const lifetime = new AbortController();
  const material = async (): Promise<SecretRecord> =>
    typeof credential.material === "function" ? credential.material() : credential.material;
  const request = async (
    path: string,
    query?: Record<string, string | number | boolean | string[] | undefined>,
    raw?: string,
    threadId?: string,
    json?: Record<string, unknown>,
  ): Promise<GmailResponse> => {
    const url = new URL(`https://gmail.googleapis.com${path}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined) continue;
      for (const each of Array.isArray(value) ? value : [value]) {
        url.searchParams.append(key, String(each));
      }
    }
    lifetime.signal.throwIfAborted();
    const token = (await material()).accessToken;
    lifetime.signal.throwIfAborted();
    if (!token) throw new Error("Google access token is unavailable.");
    const response = await fetch(url, {
      method: raw === undefined && json === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(raw !== undefined
        ? { body: JSON.stringify({ raw, ...(threadId ? { threadId } : {}) }) }
        : json !== undefined
          ? { body: JSON.stringify(json) }
          : {}),
      redirect: "manual",
      // A send already dispatched with approval finishes across routine renewal.
      // The epoch checks above still prevent a retired Actor starting a send.
      signal:
        raw === undefined
          ? AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
    });
    if (response.status === 401)
      throw new CredentialRejected({ cause: new Error("Google refused the access token.") });
    return {
      status: response.status,
      data: await response.json(),
      headers: { "content-type": "application/json" },
    };
  };
  /**
   * The token goes to Rome Cloud's gateway for one profile read and is never
   * stored there (rome-cloud docs/google-gateway.md). It leaves Core nowhere else.
   */
  const watch = async (input: GmailWatchInput): Promise<GmailWatchResult> => {
    lifetime.signal.throwIfAborted();
    const token = (await material()).accessToken;
    if (!token) throw new Error("Google access token is unavailable.");
    const response = await fetch(new URL("/v1/watch", input.gatewayUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.instanceToken}`,
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
      cache: "no-store",
      body: JSON.stringify(
        input.dryRun
          ? { userToken: token, dryRun: true }
          : { depositUrl: input.depositUrl, depositSecret: input.depositSecret, userToken: token },
      ),
      redirect: "manual",
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(30_000)]),
    });
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    const emailAddress = typeof body?.emailAddress === "string" ? body.emailAddress : "";
    const topicName = typeof body?.topicName === "string" ? body.topicName : "";
    if (!response.ok || !emailAddress || !topicName)
      return { ok: false, status: response.status, body };
    if (input.dryRun) return { ok: true, emailAddress, topicName };
    // https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/watch
    const started = await request("/gmail/v1/users/me/watch", undefined, undefined, undefined, {
      topicName,
      labelIds: ["INBOX"],
      labelFilterBehavior: "include",
    });
    const data = (started.data ?? {}) as { historyId?: unknown; expiration?: unknown };
    if (
      started.status !== 200 ||
      (typeof data.historyId !== "string" && typeof data.historyId !== "number")
    )
      return {
        ok: false,
        status: started.status,
        body: { error: "gmail_watch_refused", gmail: started.data },
      };
    return {
      ok: true,
      emailAddress,
      topicName,
      historyId: String(data.historyId),
      ...(data.expiration !== undefined ? { expiration: String(data.expiration) } : {}),
    };
  };
  return {
    operations: () => [
      {
        name: "read",
        description: "Read Gmail profile, messages and threads.",
        inputSchema: z.toJSONSchema(gmailReadSchema),
      },
      {
        name: "send",
        description: "Send an exact message approved through core:gmail_send.",
        inputSchema: z.toJSONSchema(gmailSendSchema),
      },
      {
        name: "watch",
        description: "Have Gmail announce new inbox mail through Rome Cloud's Google gateway.",
        inputSchema: z.toJSONSchema(gmailWatchSchema),
      },
    ],
    stop: () => lifetime.abort(),
    async invoke({ operation, input }) {
      if (operation === "read") {
        const parsed = gmailReadSchema.parse(input);
        return request(parsed.path, parsed.query);
      }
      if (operation === "send") {
        const parsed = gmailSendSchema.parse(input);
        // A queued approval must not switch senders after a disconnect/reconnect.
        const profile = await request("/gmail/v1/users/me/profile");
        if (
          profile.status !== 200 ||
          (profile.data as { emailAddress?: unknown })?.emailAddress !== parsed.from
        ) {
          throw new Error("The connected Gmail sender does not match the approved From address.");
        }
        return request(
          "/gmail/v1/users/me/messages/send",
          undefined,
          gmailRawMessage(parsed),
          parsed.threadId,
        );
      }
      if (operation === "watch") return watch(gmailWatchSchema.parse(input));
      throw new Error("Unsupported Gmail operation.");
    },
  };
}
